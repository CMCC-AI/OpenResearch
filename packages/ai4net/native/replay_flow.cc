// General RDMA transport-layer flow replayer against installed SimAI ns-3.
// Supports arbitrary flow arrival schedules, explicit sport/PG, ECMP seed override,
// in-flight link-down events, all 11 CC modes (DCQCN/HPCC/TIMELY/DCTCP/HPCC-PINT +
// Swift/Poseidon/Bolt/Aeolus/BFC/Custom-99), all 7 switch-side LB modes
// (ECMP/WCMP/Flowlet/DRILL/Packet-Spray/Po2C/REPS), 5-dim telemetry, and lb_stats.json.
#include "astra-sim/system/Common.hh"
#include "ai4net_ext.h"
#include "common_ai4net.h"
#include <algorithm>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <tuple>
#include <vector>

#ifdef NS3_MTP
#include "ns3/mtp-interface.h"
std::atomic<bool> ns3::MtpInterface::g_e_inCriticalSection(false);
#endif

struct FlowSpec {
  uint64_t start_ns;
  uint32_t src;
  uint32_t dst;
  uint64_t bytes;
  uint16_t pg;
  uint16_t sport; // 0 = auto-assign via portNumber
};

static uint64_t g_completed = 0;
static uint64_t g_total = 0;
static uint64_t g_first_start_ns = UINT64_MAX;
static uint64_t g_last_end_ns = 0;
static std::set<std::tuple<uint32_t, uint32_t, uint16_t>> g_seen;

static void noop_cb(void *) {}
static void on_sent(FILE *, Ptr<RdmaQueuePair>) {}

static void apply_link_down(int a, int b) {
  if (!nbr2if[n.Get(a)].count(n.Get(b))) {
    throw std::runtime_error("link-down edge missing");
  }
  std::cout << "AI4NET_EVENT time_ns=" << Simulator::Now().GetNanoSeconds()
            << " link_down=" << a << "," << b << std::endl;
  TakeDownLink(n, n.Get(a), n.Get(b));
}

static void on_received(FILE *f, Ptr<RdmaQueuePair> q) {
  auto key = std::make_tuple(q->sip.Get(), q->dip.Get(), q->sport);
  if (!g_seen.insert(key).second) {
    throw std::runtime_error("duplicate QP completion");
  }
  uint32_t src = ip_to_node_id(q->sip);
  uint32_t dst = ip_to_node_id(q->dip);
  uint64_t start_ns = q->startTime.GetNanoSeconds();
  uint64_t end_ns = Simulator::Now().GetNanoSeconds();
  if (f) {
    fprintf(f, "%u,%u,%u,%lu,%lu,%lu\n", src, dst, q->sport, q->m_size, start_ns, end_ns);
    fflush(f);
  }
  n.Get(dst)->GetObject<RdmaDriver>()->m_rdma->DeleteRxQp(q->sip.Get(), q->m_pg, q->sport);
  if (start_ns < g_first_start_ns) g_first_start_ns = start_ns;
  if (end_ns > g_last_end_ns) g_last_end_ns = end_ns;
  g_completed++;
  if (g_completed >= g_total) {
    uint64_t span = (g_last_end_ns >= g_first_start_ns) ? (g_last_end_ns - g_first_start_ns) : g_last_end_ns;
    std::cout << "AI4NET_FLOW_RESULT completed=" << g_completed
              << " expected=" << g_total
              << " duration_ns=" << span
              << " end_ns=" << g_last_end_ns << std::endl;
    Simulator::Stop();
  }
}

static std::vector<FlowSpec> load_flows(const std::string &path) {
  std::ifstream in(path);
  if (!in) throw std::runtime_error("cannot open flow file: " + path);
  std::vector<FlowSpec> flows;
  std::string line;
  while (std::getline(in, line)) {
    if (line.empty() || line[0] == '#') continue;
    std::istringstream ss(line);
    FlowSpec fs{};
    fs.pg = 3;
    fs.sport = 0;
    if (!(ss >> fs.start_ns >> fs.src >> fs.dst >> fs.bytes)) {
      throw std::runtime_error("invalid flow row: " + line);
    }
    uint32_t pg_tmp = 3, sport_tmp = 0;
    if (ss >> pg_tmp) {
      fs.pg = static_cast<uint16_t>(pg_tmp);
      if (ss >> sport_tmp) {
        fs.sport = static_cast<uint16_t>(sport_tmp);
      }
    }
    if (fs.src == fs.dst || fs.bytes == 0) {
      throw std::runtime_error("invalid flow endpoints or zero bytes");
    }
    flows.push_back(fs);
  }
  if (flows.empty()) throw std::runtime_error("empty flow schedule");
  return flows;
}

int main(int argc, char **argv) {
  if (argc == 2 && std::string(argv[1]) == "--capabilities") {
    std::cout << "AI4NET_FLOW_V2\n";
    return 0;
  }
  if (argc < 4) {
    std::cerr << "Usage: simai-replay-flow TOPO CONFIG FLOWS [--stop-ms MS] [--ecmp-seed SEED] "
                 "[--lb-mode MODE] [--flowlet-gap-us US] [--cc-params K=V,...] [--monitors] [--link-down US A B]\n";
    return 2;
  }
  try {
    std::string topo_path = argv[1];
    std::string conf_path = argv[2];
    std::string flow_path = argv[3];
    double stop_ms = 2000.0;
    bool has_ecmp_seed = false;
    uint32_t ecmp_seed_base = 0;
    uint32_t lb_mode = LB_ECMP;
    uint64_t flowlet_gap_ns = 50000ULL;
    Ai4NetCcParams cc_params;
    bool enable_monitors = false;
    bool has_link_down = false;
    uint64_t link_down_us = 0;
    int link_down_a = -1, link_down_b = -1;

    for (int i = 4; i < argc; ++i) {
      std::string arg = argv[i];
      if (arg == "--stop-ms" && i + 1 < argc) {
        stop_ms = std::stod(argv[++i]);
      } else if (arg == "--ecmp-seed" && i + 1 < argc) {
        has_ecmp_seed = true;
        ecmp_seed_base = static_cast<uint32_t>(std::stoul(argv[++i]));
      } else if (arg == "--lb-mode" && i + 1 < argc) {
        lb_mode = ParseLbModeName(argv[++i]);
      } else if (arg == "--flowlet-gap-us" && i + 1 < argc) {
        flowlet_gap_ns = uint64_t(std::max(1.0, std::stod(argv[++i])) * 1000.0);
      } else if (arg == "--cc-params" && i + 1 < argc) {
        cc_params = ParseCcParamsString(argv[++i]);
      } else if (arg == "--monitors") {
        enable_monitors = true;
      } else if (arg == "--link-down" && i + 3 < argc) {
        has_link_down = true;
        link_down_us = std::stoull(argv[++i]);
        link_down_a = std::stoi(argv[++i]);
        link_down_b = std::stoi(argv[++i]);
      } else {
        throw std::runtime_error("unknown argument: " + arg);
      }
    }

    auto flows = load_flows(flow_path);
    g_total = flows.size();

    if (!ReadConf(topo_path, conf_path)) throw std::runtime_error("ReadConf failed");
    SetConfig();
    SetupNetwork(&on_received, &on_sent);

    for (uint32_t i = 0; i < n.GetN(); ++i) {
      if (n.Get(i)->GetNodeType() == 1) {
        Ptr<Ai4NetSwitchNode> sw = DynamicCast<Ai4NetSwitchNode>(n.Get(i));
        if (sw) {
          sw->SetAi4LbConfig(lb_mode, flowlet_gap_ns, cc_params.bolt_q_thresh_kb);
          if (has_ecmp_seed) {
            sw->SetAi4EcmpSeed(ecmp_seed_base + i);
          }
        }
      }
    }

    Ai4NetCcController::Install(n, cc_mode, cc_params);

    if (enable_monitors) {
      schedule_monitor();
    }

    for (const auto &f : flows) {
      if (f.src >= n.GetN() || f.dst >= n.GetN()) {
        throw std::runtime_error("flow node id out of range");
      }
      uint32_t port = (f.sport > 0) ? f.sport : portNumber[f.src][f.dst]++;
      RdmaClientHelper helper(
          f.pg,
          serverAddress[f.src],
          serverAddress[f.dst],
          port,
          100,
          f.bytes,
          has_win ? (global_t == 1 ? maxBdp : pairBdp[n.Get(f.src)][n.Get(f.dst)]) : 0,
          global_t == 1 ? maxRtt : pairRtt[f.src][f.dst],
          &noop_cb,
          nullptr,
          0,
          f.src,
          f.dst);
      auto app = helper.Install(n.Get(f.src));
      app.Start(NanoSeconds(f.start_ns));
    }

    if (has_link_down) {
      Simulator::Schedule(MicroSeconds(link_down_us), &apply_link_down, link_down_a, link_down_b);
    }

    Simulator::Stop(MilliSeconds(stop_ms));
    Simulator::Run();
    Ai4NetCcController::WriteLbAndCcStatsFile("lb_stats.json", n, lb_mode, cc_mode);
    bool ok = (g_completed == g_total);
    if (!ok) {
      std::cerr << "AI4NET_FLOW_INCOMPLETE completed=" << g_completed
                << " expected=" << g_total << std::endl;
    }
    Ai4NetCcController::ResetRegistry();
    Simulator::Destroy();
    return ok ? 0 : 3;
  } catch (const std::exception &e) {
    std::cerr << "ERROR: " << e.what() << std::endl;
    return 2;
  }
}
