// Dependency-completion replay against installed SimAI; legacy replay unchanged.
#include "astra-sim/system/Common.hh"
#include "ai4net_ext.h"
#include "common_ai4net.h"
#include <algorithm>
#include <functional>
#include <limits>
#include <memory>
#include "dag_scheduler.h"
#include <set>
#include <sstream>
#include <stdexcept>
#ifdef NS3_MTP
#include "ns3/mtp-interface.h"
std::atomic<bool> ns3::MtpInterface::g_e_inCriticalSection(false);
#endif

struct DagTransfer { int src, dst; uint64_t bytes; };
struct DagStage {
  std::vector<int> deps;
  std::vector<DagTransfer> flows;
};
std::map<int, DagStage> dag;
std::unique_ptr<DagScheduler> scheduler;
using QpKey = std::tuple<uint32_t, uint32_t, uint16_t>;
std::map<QpKey, int> qp_stage;
std::set<QpKey> seen;
uint64_t completed = 0, total = 0, begin_ns = 0;
int64_t launch_ns = 6000;
FILE *stage_log = nullptr, *map_log = nullptr;
void launch_stage(int stage);

uint64_t unsigned_number(const std::string& text) {
  if (text.empty() || text.find_first_not_of("0123456789") != std::string::npos)
    throw std::runtime_error("expected unsigned decimal integer");
  size_t count = 0;
  auto value = std::stoull(text, &count);
  if (count != text.size() || value > uint64_t(std::numeric_limits<int64_t>::max()))
    throw std::runtime_error("integer exceeds supported range");
  return value;
}
int bounded_id(const std::string& text) {
  auto value = unsigned_number(text);
  if (value > 65535) throw std::runtime_error("node/stage ID exceeds supported range");
  return int(value);
}
void parse_schedule(const std::string& path) {
  std::ifstream in(path);
  if (!in) throw std::runtime_error("cannot open DAG schedule");
  std::string line;
  bool magic = false;
  std::map<int, std::vector<DagTransfer>> pending_flows;
  while (std::getline(in, line)) {
    if (line.empty()) continue;
    if (line == "# dag-v1") { magic = true; continue; }
    if (line[0] == '#') continue;
    std::istringstream row(line);
    std::string type, a, b, c, d, extra;
    row >> type;
    if (type == "stage") {
      if (!(row >> a >> b) || (row >> extra)) throw std::runtime_error("invalid stage declaration");
      int id = bounded_id(a);
      if (dag.count(id)) throw std::runtime_error("duplicate stage declaration");
      DagStage stage;
      if (b != "-") {
        if (b.front() == ',' || b.back() == ',') throw std::runtime_error("invalid dependency list");
        std::istringstream fields(b); std::string dep;
        std::set<int> unique;
        while (std::getline(fields, dep, ',')) {
          int value = bounded_id(dep);
          if (value == id || !unique.insert(value).second) throw std::runtime_error("invalid repeated/self dependency");
          stage.deps.push_back(value);
        }
      }
      dag.emplace(id, stage);
    } else if (type == "flow") {
      if (!(row >> a >> b >> c >> d) || (row >> extra)) throw std::runtime_error("invalid flow declaration");
      int id = bounded_id(a), src = bounded_id(b), dst = bounded_id(c);
      uint64_t bytes = unsigned_number(d);
      if (src == dst || !bytes) throw std::runtime_error("invalid flow endpoint/size");
      pending_flows[id].push_back({src, dst, bytes});
    } else throw std::runtime_error("unknown DAG schedule declaration");
  }
  if (!magic || dag.empty()) throw std::runtime_error("missing DAG-v1 marker or empty schedule");
  for (const auto& entry : pending_flows) {
    if (!dag.count(entry.first)) throw std::runtime_error("flow references undeclared stage");
    dag.at(entry.first).flows = entry.second;
  }
  for (const auto& entry : dag) {
    if (entry.second.flows.empty()) throw std::runtime_error("empty stage");
    if (entry.first >= int(dag.size())) throw std::runtime_error("stage IDs must be contiguous from zero");
    for (int dep : entry.second.deps)
      if (!dag.count(dep)) throw std::runtime_error("unknown stage dependency");
    std::set<std::pair<int,int>> pairs;
    for (const auto& flow : entry.second.flows)
      if (!pairs.insert({flow.src, flow.dst}).second) throw std::runtime_error("same-stage pairs must be coalesced");
    total += entry.second.flows.size();
  }
  std::map<int,int> colors;
  std::function<void(int)> visit = [&](int id) {
    if (colors[id] == 1) throw std::runtime_error("cyclic stage dependencies");
    if (colors[id] == 2) return;
    colors[id] = 1;
    for (int dep : dag.at(id).deps) visit(dep);
    colors[id] = 2;
  };
  for (const auto& entry : dag) visit(entry.first);
}
void check_endpoints(const std::string& topology_path) {
  std::ifstream in(topology_path);
  unsigned count, gpu_types, unused, switches, links;
  std::string gpu;
  if (!(in >> count >> gpu_types >> unused >> switches >> links >> gpu) || switches > count)
    throw std::runtime_error("invalid topology header");
  std::set<unsigned> switch_ids;
  for (unsigned i = 0, id; i < switches; ++i) {
    if (!(in >> id) || id >= count || !switch_ids.insert(id).second)
      throw std::runtime_error("invalid topology switch IDs");
  }
  for (const auto& entry : dag) for (const auto& flow : entry.second.flows)
    if (unsigned(flow.src) >= count || unsigned(flow.dst) >= count ||
        switch_ids.count(flow.src) || switch_ids.count(flow.dst))
      throw std::runtime_error("flow endpoint is not a topology rank");
}
void schedule_ready() {
  for (int id : scheduler->take_ready())
    Simulator::Schedule(NanoSeconds(launch_ns), &launch_stage, id);
}
void noop(void*) {}
void sent(FILE*, Ptr<RdmaQueuePair>) {}
void received(FILE* f, Ptr<RdmaQueuePair> q) {
  uint32_t src = ip_to_node_id(q->sip), dst = ip_to_node_id(q->dip);
  QpKey key = std::make_tuple(src, dst, q->sport);
  if (!seen.insert(key).second || !qp_stage.count(key)) throw std::runtime_error("duplicate/unknown QP completion");
  int id = qp_stage.at(key);
  fprintf(f, "%u,%u,%u,%llu,%llu,%llu\n", src, dst, q->sport,
          (unsigned long long)q->m_size, (unsigned long long)q->startTime.GetNanoSeconds(),
          (unsigned long long)Simulator::Now().GetNanoSeconds());
  fflush(f);
  n.Get(dst)->GetObject<RdmaDriver>()->m_rdma->DeleteRxQp(q->sip.Get(), q->m_pg, q->sport);
  ++completed;
  if (scheduler->complete_qp(id)) {
    fprintf(stage_log, "%d,1,%llu\n", id, (unsigned long long)Simulator::Now().GetNanoSeconds());
    fflush(stage_log);
    if (completed == total) {
      std::cout << "BENCH_DAG_RESULT completed=" << completed << " expected=" << total
                << " duration_ns=" << Simulator::Now().GetNanoSeconds()-begin_ns << std::endl;
      Simulator::Stop();
    } else schedule_ready();
  }
}
void launch_stage(int id) {
  auto& stage = dag.at(id);
  scheduler->start(id);
  fprintf(stage_log, "%d,0,%llu\n", id, (unsigned long long)Simulator::Now().GetNanoSeconds());
  fflush(stage_log);
  for (const auto& flow : stage.flows) {
    uint32_t port = portNumber[flow.src][flow.dst]++;
    if (port > 65535) throw std::runtime_error("QP source port exhausted");
    QpKey key = std::make_tuple(flow.src, flow.dst, uint16_t(port));
    if (!qp_stage.emplace(key, id).second) throw std::runtime_error("QP identity reused");
    fprintf(map_log, "%d,%d,%d,%u,%llu\n", id, flow.src, flow.dst, port, (unsigned long long)flow.bytes);
    fflush(map_log);
    RdmaClientHelper helper(3, serverAddress[flow.src], serverAddress[flow.dst], port, 100,
      flow.bytes, has_win ? (global_t == 1 ? maxBdp : pairBdp[n.Get(flow.src)][n.Get(flow.dst)]) : 0,
      global_t == 1 ? maxRtt : pairRtt[flow.src][flow.dst], &noop, nullptr, 0, flow.src, flow.dst);
    auto app = helper.Install(n.Get(flow.src));
    app.Start(NanoSeconds(0));
  }
}
static void apply_dag_link_down(int a, int b) {
  if (!nbr2if[n.Get(a)].count(n.Get(b))) throw std::runtime_error("link-down edge missing");
  TakeDownLink(n, n.Get(a), n.Get(b));
}

int main(int argc, char** argv) {
  if (argc == 2 && std::string(argv[1]) == "--capabilities") {
    std::cout << "BENCH_DAG_V1\n"; return 0;
  }
  if (argc < 4) {
    std::cerr << "replay-dag TOPO CONFIG SCHEDULE [LAUNCH_NS] [--lb-mode M] [--flowlet-gap-us US] [--ecmp-seed S] [--cc-params K=V] [--monitors] [--link-down US A B]\n";
    return 2;
  }
  try {
    int arg_idx = 4;
    if (arg_idx < argc && argv[arg_idx][0] != '-') {
      launch_ns = int64_t(unsigned_number(argv[arg_idx++]));
    }
    uint32_t lb_mode = LB_ECMP;
    uint64_t flowlet_gap_ns = 50000ULL;
    bool has_ecmp_seed = false;
    uint32_t ecmp_seed_base = 0;
    Ai4NetCcParams cc_params;
    bool enable_monitors = false;
    bool has_link_down = false;
    uint64_t link_down_us = 0;
    int link_down_a = -1, link_down_b = -1;
    for (; arg_idx < argc; ++arg_idx) {
      std::string a = argv[arg_idx];
      if (a == "--lb-mode" && arg_idx + 1 < argc) lb_mode = ParseLbModeName(argv[++arg_idx]);
      else if (a == "--flowlet-gap-us" && arg_idx + 1 < argc) flowlet_gap_ns = uint64_t(std::max(1.0, std::stod(argv[++arg_idx])) * 1000.0);
      else if (a == "--ecmp-seed" && arg_idx + 1 < argc) { has_ecmp_seed = true; ecmp_seed_base = uint32_t(std::stoul(argv[++arg_idx])); }
      else if (a == "--cc-params" && arg_idx + 1 < argc) cc_params = ParseCcParamsString(argv[++arg_idx]);
      else if (a == "--monitors") enable_monitors = true;
      else if (a == "--link-down" && arg_idx + 3 < argc) {
        has_link_down = true;
        link_down_us = std::stoull(argv[++arg_idx]);
        link_down_a = std::stoi(argv[++arg_idx]);
        link_down_b = std::stoi(argv[++arg_idx]);
      }
    }
    parse_schedule(argv[3]);
    check_endpoints(argv[1]);
    std::map<int, DagScheduler::Node> nodes;
    for (const auto& entry : dag)
      nodes.emplace(entry.first, DagScheduler::Node{entry.second.deps, entry.second.flows.size()});
    scheduler.reset(new DagScheduler(nodes));
    if (!ReadConf(argv[1], argv[2])) throw std::runtime_error("ReadConf failed");
    SetConfig();
    SetupNetwork(&received, &sent);
    for (uint32_t i = 0; i < n.GetN(); ++i) {
      if (n.Get(i)->GetNodeType() == 1) {
        Ptr<Ai4NetSwitchNode> sw = DynamicCast<Ai4NetSwitchNode>(n.Get(i));
        if (sw) {
          sw->SetAi4LbConfig(lb_mode, flowlet_gap_ns, cc_params.bolt_q_thresh_kb);
          if (has_ecmp_seed) sw->SetAi4EcmpSeed(ecmp_seed_base + i);
        }
      }
    }
    Ai4NetCcController::Install(n, cc_mode, cc_params);
    if (enable_monitors) schedule_monitor();
    if (has_link_down) Simulator::Schedule(MicroSeconds(link_down_us), &apply_dag_link_down, link_down_a, link_down_b);
    stage_log = fopen("dag_stage_events.csv", "w");
    map_log = fopen("qp_map.csv", "w");
    if (!stage_log || !map_log) throw std::runtime_error("cannot open DAG logs");
    fprintf(stage_log, "stage,event,time_ns\n");
    fprintf(map_log, "stage,src,dst,sport,bytes\n");
    begin_ns = Simulator::Now().GetNanoSeconds();
    schedule_ready();
    Simulator::Stop(Seconds(1));
    Simulator::Run();
    Ai4NetCcController::WriteLbAndCcStatsFile("lb_stats.json", n, lb_mode, cc_mode);
    bool ok = completed == total;
    if (!ok) std::cerr << "BENCH_DAG_INCOMPLETE completed=" << completed << " expected=" << total << std::endl;
    Ai4NetCcController::ResetRegistry();
    Simulator::Destroy();
    fclose(stage_log); fclose(map_log);
    return ok ? 0 : 3;
  } catch (const std::exception& e) {
    std::cerr << e.what() << std::endl;
    return 2;
  }
}
