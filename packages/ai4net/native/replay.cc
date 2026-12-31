// Uses the installed SimAI ns-3 network model; no changes to upstream sources.
#include "astra-sim/system/Common.hh"
#include "common.h"
#include <set>
#include <sstream>
#include <stdexcept>
#ifdef NS3_MTP
#include "ns3/mtp-interface.h"
std::atomic<bool> ns3::MtpInterface::g_e_inCriticalSection(false);
#endif

struct Transfer { int stage, src, dst; uint64_t bytes; };
std::map<int, std::vector<Transfer>> stages;
std::map<int, std::vector<Transfer>>::iterator current;
uint64_t completed = 0, total = 0, pending = 0;
uint64_t begin_ns = 0;
int launch_ns = 6000;
FILE* stage_log = nullptr;
std::set<std::tuple<uint32_t,uint32_t,uint16_t>> seen;
void launch_stage();
void apply_down(int a,int b) {
  if (!nbr2if[n.Get(a)].count(n.Get(b))) throw std::runtime_error("link-down edge missing");
  std::cout << "BENCH_EVENT time_ns=" << Simulator::Now().GetNanoSeconds()
            << " link_down=" << a << "," << b << std::endl;
  TakeDownLink(n,n.Get(a),n.Get(b));
}
void noop(void*) {}
void sent(FILE*, Ptr<RdmaQueuePair>) {}
void received(FILE* f, Ptr<RdmaQueuePair> q) {
  auto key = std::make_tuple(q->sip.Get(), q->dip.Get(), q->sport);
  if (!seen.insert(key).second) throw std::runtime_error("duplicate QP completion");
  uint32_t src = ip_to_node_id(q->sip), dst = ip_to_node_id(q->dip);
  fprintf(f, "%u,%u,%u,%lu,%lu,%lu\n", src, dst, q->sport, q->m_size,
          q->startTime.GetNanoSeconds(), Simulator::Now().GetNanoSeconds());
  fflush(f);
  n.Get(dst)->GetObject<RdmaDriver>()->m_rdma->DeleteRxQp(q->sip.Get(), q->m_pg, q->sport);
  completed++;
  if (--pending == 0) {
    fprintf(stage_log, "%d,%lu\n", current->first, Simulator::Now().GetNanoSeconds());
    fflush(stage_log);
    ++current;
    if (current == stages.end()) {
      std::cout << "BENCH_RESULT completed=" << completed << " expected=" << total
                << " duration_ns=" << Simulator::Now().GetNanoSeconds()-begin_ns << std::endl;
      Simulator::Stop();
    } else Simulator::ScheduleNow(&launch_stage);
  }
}
void launch_stage() {
  pending = current->second.size();
  for (const auto &f : current->second) {
    uint32_t port = portNumber[f.src][f.dst]++;
    RdmaClientHelper helper(3, serverAddress[f.src], serverAddress[f.dst], port, 100,
      f.bytes, has_win ? (global_t == 1 ? maxBdp : pairBdp[n.Get(f.src)][n.Get(f.dst)]) : 0,
      global_t == 1 ? maxRtt : pairRtt[f.src][f.dst], &noop, nullptr, 0, f.src, f.dst);
    auto app = helper.Install(n.Get(f.src));
    app.Start(NanoSeconds(launch_ns));
  }
}
int main(int argc, char** argv) {
  if (argc < 4) { std::cerr << "replay TOPO CONFIG SCHEDULE [LAUNCH_NS] [LINK_DOWN_US A B]\n"; return 2; }
  try {
    if (argc >= 5) launch_ns = std::stoi(argv[4]);
    std::ifstream in(argv[3]);
    if (!in) throw std::runtime_error("cannot open schedule");
    std::string line;
    while (std::getline(in, line)) {
      if (line.empty() || line[0] == '#') continue;
      std::istringstream row(line); Transfer f;
      if (!(row >> f.stage >> f.src >> f.dst >> f.bytes) || f.src==f.dst || !f.bytes)
        throw std::runtime_error("invalid transfer");
      stages[f.stage].push_back(f); total++;
    }
    if (!total) throw std::runtime_error("empty schedule");
    // Single event scheduler: deterministic, no nested multithread callbacks.
    if (!ReadConf(argv[1], argv[2])) throw std::runtime_error("ReadConf failed");
    SetConfig();
    SetupNetwork(&received, &sent);
    current = stages.begin();
    stage_log = fopen("stage_completion.csv", "w");
    if (!stage_log) throw std::runtime_error("cannot open stage log");
    if (argc == 8) Simulator::Schedule(MicroSeconds(std::stoull(argv[5])),
        &apply_down, std::stoi(argv[6]), std::stoi(argv[7]));
    begin_ns = Simulator::Now().GetNanoSeconds();
    Simulator::ScheduleNow(&launch_stage);
    Simulator::Stop(Seconds(1));
    Simulator::Run();
    bool ok = completed == total;
    if (!ok) std::cerr << "BENCH_INCOMPLETE completed=" << completed << " expected=" << total << std::endl;
    Simulator::Destroy(); fclose(stage_log);
    return ok ? 0 : 3;
  } catch (const std::exception& e) { std::cerr << e.what() << std::endl; return 2; }
}
