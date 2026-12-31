// AI4Network SimAI/ns-3 Extensions (Host /home/songz/SimAI remains strictly read-only).
// Provides:
//   1. Ai4NetSwitchNode : public SwitchNode
//      - Fixes upstream SimAI +10 IntHeader offset bug for HPCC (cc=3) & HPCC-PINT (cc=10)
//      - Implements 7 real switch-side LB modes:
//          0 = ecmp         (native 5-tuple Murmur3 ECMP)
//          1 = wcmp         (bandwidth/LP-weighted ECMP)
//          2 = flowlet      (LetFlow / Flowlet switching with configurable gap_us)
//          3 = drill        (SIGCOMM'17 DRILL Power-of-Two-Choices + prev-best port memory)
//          4 = packet_spray (Per-packet DRB round-robin spraying)
//          5 = po2c         (Congestion-aware Po2C / CONGA-style queue+ECN+util scoring)
//          6 = reps         (NSDI'25 REPS path entropy recycling on ECN congestion)
//      - Supports Bolt (cc=13) sub-RTT low-threshold ECN signaling
//      - Exports switch-level port & LB telemetry (lb_stats.json)
//   2. Ai4NetCcController
//      - Wraps QbbNetDevice::m_rdmaReceiveCb for extended CC modes (cc_mode >= 11):
//          11 = swift       (SIGCOMM'20 delay-based target-RTT AIMD)
//          12 = poseidon    (NSDI'23 minimal path queuing delay multiplicative adaptation)
//          13 = bolt        (EuroSys'23 sub-RTT explicit low-threshold queue feedback)
//          14 = aeolus      (SIGCOMM'20 first-RTT speculative burst + fast selective backoff)
//          15 = bfc         (SIGCOMM'21 per-flow virtual-queue fair-share backpressure)
//          99 = custom_cc   (RSI-CC programmable parameterized control law)
#ifndef AI4NET_EXT_H
#define AI4NET_EXT_H

#include "ns3/callback.h"
#include "ns3/data-rate.h"
#include "ns3/flow-id-tag.h"
#include "ns3/int-header.h"
#include "ns3/ipv4-header.h"
#include "ns3/node-container.h"
#include "ns3/pint.h"
#include "ns3/ppp-header.h"
#include "ns3/qbb-header.h"
#include "ns3/qbb-net-device.h"
#include "ns3/rdma-driver.h"
#include "ns3/rdma-hw.h"
#include "ns3/simulator.h"
#include "ns3/switch-node.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <map>
#include <sstream>
#include <string>
#include <unordered_map>
#include <vector>

namespace ns3 {

enum Ai4NetLbMode : uint32_t {
  LB_ECMP = 0,
  LB_WCMP = 1,
  LB_FLOWLET = 2,
  LB_DRILL = 3,
  LB_PACKET_SPRAY = 4,
  LB_PO2C = 5,
  LB_REPS = 6,
};

struct Ai4NetCcParams {
  double target_rtt_us = 12.0;    // Target RTT / queueing delay (Swift/Poseidon/Custom)
  double base_rtt_us = 4.0;       // Fabric baseline RTT
  double ecn_md = 0.35;           // Multiplicative decrease factor on ECN/CNP
  double rtt_md = 0.25;           // Multiplicative decrease factor on RTT > target
  double ai_gbps = 1.5;           // Additive increase step per RTT (Gbps)
  double min_rate_gbps = 1.0;     // Floor rate (Gbps)
  double target_u = 0.92;         // Target link utilization
  uint32_t bolt_q_thresh_kb = 4;  // Bolt sub-RTT queue marking threshold (KB)
};

inline uint32_t ParseLbModeName(const std::string &name) {
  std::string s = name;
  std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return char(std::tolower(c)); });
  if (s == "0" || s == "ecmp") return LB_ECMP;
  if (s == "1" || s == "wcmp") return LB_WCMP;
  if (s == "2" || s == "flowlet" || s == "letflow") return LB_FLOWLET;
  if (s == "3" || s == "drill") return LB_DRILL;
  if (s == "4" || s == "packet_spray" || s == "spray" || s == "drb" || s == "rps") return LB_PACKET_SPRAY;
  if (s == "5" || s == "po2c" || s == "conga") return LB_PO2C;
  if (s == "6" || s == "reps" || s == "conweave") return LB_REPS;
  return LB_ECMP;
}

inline Ai4NetCcParams ParseCcParamsString(const std::string &raw) {
  Ai4NetCcParams p;
  std::stringstream ss(raw);
  std::string tok;
  while (std::getline(ss, tok, ',')) {
    auto eq = tok.find('=');
    if (eq == std::string::npos) continue;
    std::string k = tok.substr(0, eq);
    std::string v = tok.substr(eq + 1);
    try {
      if (k == "target_rtt_us") p.target_rtt_us = std::stod(v);
      else if (k == "base_rtt_us") p.base_rtt_us = std::stod(v);
      else if (k == "ecn_md") p.ecn_md = std::stod(v);
      else if (k == "rtt_md") p.rtt_md = std::stod(v);
      else if (k == "ai_gbps") p.ai_gbps = std::stod(v);
      else if (k == "min_rate_gbps") p.min_rate_gbps = std::stod(v);
      else if (k == "target_u") p.target_u = std::stod(v);
      else if (k == "bolt_q_thresh_kb") p.bolt_q_thresh_kb = uint32_t(std::stoul(v));
    } catch (...) {
    }
  }
  return p;
}

class Ai4NetSwitchNode : public SwitchNode {
public:
  static TypeId GetTypeId(void) {
    static TypeId tid = TypeId("ns3::Ai4NetSwitchNode")
                            .SetParent<SwitchNode>()
                            .AddConstructor<Ai4NetSwitchNode>();
    return tid;
  }

  Ai4NetSwitchNode() : SwitchNode() {
    std::memset(m_ai4_txBytes, 0, sizeof(m_ai4_txBytes));
    std::memset(m_ai4_lastPktSize, 0, sizeof(m_ai4_lastPktSize));
    std::memset(m_ai4_lastPktTs, 0, sizeof(m_ai4_lastPktTs));
    std::memset(m_ai4_u, 0, sizeof(m_ai4_u));
    std::memset(m_ai4_portBytes, 0, sizeof(m_ai4_portBytes));
    std::memset(m_ai4_portPkts, 0, sizeof(m_ai4_portPkts));
    std::memset(m_ai4_portEcnMarks, 0, sizeof(m_ai4_portEcnMarks));
    std::memset(m_ai4_portEcnEma, 0, sizeof(m_ai4_portEcnEma));
    std::memset(m_ai4_portCongestedUntilNs, 0, sizeof(m_ai4_portCongestedUntilNs));
    std::memset(m_ai4_portWeight, 0, sizeof(m_ai4_portWeight));
  }

  void AddAi4TableEntry(Ipv4Address &dstAddr, uint32_t intf_idx) {
    SwitchNode::AddTableEntry(dstAddr, intf_idx);
    m_ai4_rtTable[dstAddr.Get()].push_back(int(intf_idx));
  }

  void ClearAi4Table() {
    SwitchNode::ClearTable();
    m_ai4_rtTable.clear();
    m_flowletTable.clear();
    m_drillPrevBest.clear();
    m_repsFlowPort.clear();
  }

  void SetAi4EcmpSeed(uint32_t seed) {
    SwitchNode::SetEcmpSeed(seed);
    m_ai4_ecmpSeed = seed;
  }

  void SetAi4LbConfig(uint32_t lbMode, uint64_t flowletGapNs, uint32_t boltQThreshKb) {
    m_lbMode = lbMode;
    m_flowletGapNs = (flowletGapNs > 0) ? flowletGapNs : 50000ULL;
    m_boltQThreshBytes = uint64_t(std::max<uint32_t>(1, boltQThreshKb)) * 1024ULL;
  }

  void SetPortWeight(uint32_t ifIndex, double weight) {
    if (ifIndex < kMaxPorts && weight > 0.0) {
      m_ai4_portWeight[ifIndex] = weight;
    }
  }

  bool SwitchReceiveFromDevice(Ptr<NetDevice> device, Ptr<Packet> packet, CustomHeader &ch) override {
    if (m_lbMode == LB_ECMP || ch.l3Prot != 0x11) {
      return SwitchNode::SwitchReceiveFromDevice(device, packet, ch);
    }

    auto it = m_ai4_rtTable.find(ch.dip);
    if (it == m_ai4_rtTable.end() || it->second.empty()) {
      return SwitchNode::SwitchReceiveFromDevice(device, packet, ch);
    }

    const auto &nexthops = it->second;
    uint32_t qIndex = ch.udp.pg;
    int outIdx = (nexthops.size() == 1) ? nexthops[0] : PickNexthopAi4(nexthops, ch, qIndex);
    if (outIdx < 0 || uint32_t(outIdx) >= m_devices.size() || !m_devices[outIdx]->IsLinkUp()) {
      // Fallback to first live nexthop if any
      outIdx = -1;
      for (int cand : nexthops) {
        if (cand >= 0 && uint32_t(cand) < m_devices.size() && m_devices[cand]->IsLinkUp()) {
          outIdx = cand;
          break;
        }
      }
      if (outIdx < 0) return true;
    }

    FlowIdTag t;
    packet->PeekPacketTag(t);
    uint32_t inDev = t.GetFlowId();
    if (qIndex != 0) {
      if (m_mmu->CheckIngressAdmission(inDev, qIndex, packet->GetSize()) &&
          m_mmu->CheckEgressAdmission(outIdx, qIndex, packet->GetSize())) {
        m_mmu->UpdateIngressAdmission(inDev, qIndex, packet->GetSize());
        m_mmu->UpdateEgressAdmission(outIdx, qIndex, packet->GetSize());
      } else {
        m_ai4_drops++;
        return true;
      }
      Ptr<QbbNetDevice> inDevPtr = DynamicCast<QbbNetDevice>(m_devices[inDev]);
      if (inDevPtr && m_mmu->CheckShouldPause(inDev, qIndex)) {
        inDevPtr->SendPfc(qIndex, 0);
        m_mmu->SetPause(inDev, qIndex);
      }
    }
    m_devices[outIdx]->SwitchSend(qIndex, packet, ch);
    return true;
  }

  void SwitchNotifyDequeue(uint32_t ifIndex, uint32_t qIndex, Ptr<Packet> p) override {
    uint32_t saved_cc = m_ccMode;
    if (saved_cc == 3 || saved_cc == 10 || saved_cc >= 11) {
      // Prevent upstream buggy +6 IntHeader mutation while preserving MMU/PFC/ECN/BW logic.
      m_ccMode = 0;
    }
    bool willEcn = (qIndex != 0 && m_ecnEnabled && m_mmu->ShouldSendCN(ifIndex, qIndex));
    SwitchNode::SwitchNotifyDequeue(ifIndex, qIndex, p);
    m_ccMode = saved_cc;

    uint64_t now_t = Simulator::Now().GetTimeStep();
    Ptr<QbbNetDevice> dev = DynamicCast<QbbNetDevice>(m_devices[ifIndex]);
    uint64_t qlen = dev ? dev->GetQueue()->GetNBytesTotal() : 0;

    // Bolt (cc_mode=13) sub-RTT low-threshold ECN marking
    if (saved_cc == 13 && qIndex != 0 && dev && qlen >= m_boltQThreshBytes) {
      if (!willEcn) {
        PppHeader ppp;
        Ipv4Header h;
        p->RemoveHeader(ppp);
        p->RemoveHeader(h);
        h.SetEcn((Ipv4Header::EcnType)0x03);
        p->AddHeader(h);
        p->AddHeader(ppp);
        willEcn = true;
      }
      m_boltMarks++;
    }

    if (ifIndex < kMaxPorts) {
      m_ai4_portBytes[ifIndex] += p->GetSize();
      m_ai4_portPkts[ifIndex] += 1;
      if (willEcn) {
        m_ai4_portEcnMarks[ifIndex] += 1;
        m_ai4_portEcnEma[ifIndex] = 0.85 * m_ai4_portEcnEma[ifIndex] + 0.15;
        m_ai4_portCongestedUntilNs[ifIndex] = now_t + 30000ULL; // 30 us eviction window for REPS
      } else {
        m_ai4_portEcnEma[ifIndex] *= 0.992;
      }
    }

    if (saved_cc == 3 || saved_cc == 10) {
      uint8_t *buf = p->GetBuffer();
      if (buf && buf[PppHeader::GetStaticSize() + 9] == 0x11 && dev) {
        // ppp(2) + ipv4(20) + udp(8) + SimpleSeqTs(uint64_t seq=8 + uint16_t pg=2) = +10
        IntHeader *ih = (IntHeader *)&buf[PppHeader::GetStaticSize() + 20 + 8 + 10];
        if (saved_cc == 3) {
          ih->PushHop(now_t, m_ai4_txBytes[ifIndex], qlen, dev->GetDataRate().GetBitRate());
        } else if (saved_cc == 10) {
          uint64_t dt = now_t - m_ai4_lastPktTs[ifIndex];
          if (dt > m_maxRtt) dt = m_maxRtt;
          uint64_t B = dev->GetDataRate().GetBitRate() / 8;
          int b = 20, m = 16, l = 20;
          int sft = logres_shift(b, l);
          double fct = 1 << sft;
          double log_T = std::log2(m_maxRtt) * fct;
          double log_B = std::log2(B) * fct;
          double log_1e9 = std::log2(1e9) * fct;
          double qterm = 0, byteTerm = 0, uTerm = 0;
          if ((qlen >> 8) > 0 && dt > 0) {
            int log_dt = log2apprx(dt, b, m, l);
            int log_qlen = log2apprx(qlen >> 8, b, m, l);
            qterm = std::pow(2.0, (log_dt + log_qlen + log_1e9 - log_B - 2 * log_T) / fct) * 256.0;
          }
          if (m_ai4_lastPktSize[ifIndex] > 0) {
            int log_byte = log2apprx(m_ai4_lastPktSize[ifIndex], b, m, l);
            byteTerm = std::pow(2.0, (log_byte + log_1e9 - log_B - log_T) / fct);
          }
          if (m_maxRtt > dt && m_ai4_u[ifIndex] > 0) {
            int log_T_dt = log2apprx(m_maxRtt - dt, b, m, l);
            int log_u = log2apprx(int(std::round(m_ai4_u[ifIndex] * 8192)), b, m, l);
            uTerm = std::pow(2.0, (log_T_dt + log_u - log_T) / fct) / 8192.0;
          }
          double newU = qterm + byteTerm + uTerm;
          uint16_t power = Pint::encode_u(newU);
          if (power > ih->GetPower()) ih->SetPower(power);
          m_ai4_u[ifIndex] = newU;
        }
      }
    }

    if (ifIndex < kMaxPorts) {
      m_ai4_txBytes[ifIndex] += p->GetSize();
      m_ai4_lastPktSize[ifIndex] = p->GetSize();
      m_ai4_lastPktTs[ifIndex] = now_t;
    }
  }

  void WriteStatsJson(std::ostream &os) const {
    os << "{\"switch_id\":" << GetId()
       << ",\"lb_mode\":" << m_lbMode
       << ",\"flowlet_switches\":" << m_flowletSwitches
       << ",\"reps_evictions\":" << m_repsEvictions
       << ",\"spray_packets\":" << m_sprayPackets
       << ",\"bolt_marks\":" << m_boltMarks
       << ",\"drops\":" << m_ai4_drops
       << ",\"ports\":[";
    bool first = true;
    uint32_t ndev = std::min<uint32_t>(m_devices.size(), kMaxPorts);
    for (uint32_t p = 1; p < ndev; ++p) {
      if (m_ai4_portPkts[p] == 0 && m_ai4_portEcnMarks[p] == 0) continue;
      if (!first) os << ",";
      first = false;
      Ptr<QbbNetDevice> dev = DynamicCast<QbbNetDevice>(m_devices[p]);
      double bwGbps = dev ? (double(dev->GetDataRate().GetBitRate()) / 1e9) : 0.0;
      os << "{\"port\":" << p
         << ",\"bw_gbps\":" << bwGbps
         << ",\"tx_bytes\":" << m_ai4_portBytes[p]
         << ",\"tx_pkts\":" << m_ai4_portPkts[p]
         << ",\"ecn_marks\":" << m_ai4_portEcnMarks[p] << "}";
    }
    os << "]}";
  }

private:
  static const uint32_t kMaxPorts = 1025;

  static uint32_t Hash5Tuple(const CustomHeader &ch, uint32_t seed) {
    uint32_t a = ch.sip ^ (seed * 2654435761U);
    uint32_t b = ch.dip ^ ((uint32_t(ch.udp.sport) << 16) | uint32_t(ch.udp.dport));
    uint32_t h = a * 0xcc9e2d51U;
    h = (h << 15) | (h >> 17);
    h ^= b * 0x1b873593U;
    h ^= (h >> 16);
    h *= 0x85ebca6bU;
    h ^= (h >> 13);
    return h;
  }

  double PortBwGbps(int ifIdx) const {
    if (ifIdx < 0 || uint32_t(ifIdx) >= m_devices.size()) return 1.0;
    Ptr<QbbNetDevice> dev = DynamicCast<QbbNetDevice>(m_devices[ifIdx]);
    if (!dev) return 1.0;
    double g = double(dev->GetDataRate().GetBitRate()) / 1e9;
    return (g > 0.1) ? g : 1.0;
  }

  int PickNexthopAi4(const std::vector<int> &nexthops, const CustomHeader &ch, uint32_t qIndex) {
    uint64_t now_ns = Simulator::Now().GetTimeStep();
    uint32_t h = Hash5Tuple(ch, m_ai4_ecmpSeed);
    size_t k = nexthops.size();

    if (m_lbMode == LB_WCMP) {
      double totalW = 0.0;
      for (int p : nexthops) {
        double w = (p >= 0 && uint32_t(p) < kMaxPorts && m_ai4_portWeight[p] > 0.0)
                       ? m_ai4_portWeight[p]
                       : PortBwGbps(p);
        totalW += w;
      }
      double bucket = (double(h % 10000U) / 10000.0) * totalW;
      double acc = 0.0;
      for (int p : nexthops) {
        double w = (p >= 0 && uint32_t(p) < kMaxPorts && m_ai4_portWeight[p] > 0.0)
                       ? m_ai4_portWeight[p]
                       : PortBwGbps(p);
        acc += w;
        if (bucket <= acc) return p;
      }
      return nexthops.back();
    }

    if (m_lbMode == LB_FLOWLET) {
      uint64_t fkey = (uint64_t(ch.sip) << 32) ^ (uint64_t(ch.dip) << 16) ^ uint64_t(ch.udp.sport);
      auto it = m_flowletTable.find(fkey);
      if (it == m_flowletTable.end()) {
        size_t chosen = h % k;
        m_flowletTable[fkey] = {now_ns, chosen};
        return nexthops[chosen];
      }
      if (now_ns - it->second.first >= m_flowletGapNs) {
        // Choose least loaded among rotated candidates on flowlet boundary
        size_t nextChoice = (it->second.second + 1) % k;
        uint64_t bestQ = UINT64_MAX;
        for (size_t c = 0; c < k; ++c) {
          size_t idx = (it->second.second + 1 + c) % k;
          uint64_t q = m_mmu->egress_bytes[nexthops[idx]][qIndex];
          if (q < bestQ) {
            bestQ = q;
            nextChoice = idx;
          }
        }
        if (nextChoice != it->second.second) m_flowletSwitches++;
        it->second = {now_ns, nextChoice};
      } else {
        it->second.first = now_ns;
      }
      return nexthops[it->second.second % k];
    }

    if (m_lbMode == LB_DRILL) {
      m_rngState = m_rngState * 6364136223846793005ULL + 1442695040888963407ULL;
      size_t i1 = size_t((m_rngState >> 32) % k);
      m_rngState = m_rngState * 6364136223846793005ULL + 1442695040888963407ULL;
      size_t i2 = size_t((m_rngState >> 32) % k);
      if (i2 == i1 && k > 1) i2 = (i1 + 1) % k;
      size_t prev = m_drillPrevBest.count(ch.dip) ? (m_drillPrevBest[ch.dip] % k) : i1;
      size_t best = i1;
      uint64_t bestQ = m_mmu->egress_bytes[nexthops[i1]][qIndex];
      for (size_t cand : {i2, prev}) {
        uint64_t q = m_mmu->egress_bytes[nexthops[cand]][qIndex];
        if (q < bestQ) {
          bestQ = q;
          best = cand;
        }
      }
      m_drillPrevBest[ch.dip] = best;
      return nexthops[best];
    }

    if (m_lbMode == LB_PACKET_SPRAY) {
      uint64_t c = m_sprayCounter[ch.dip]++;
      m_sprayPackets++;
      return nexthops[size_t(c % k)];
    }

    if (m_lbMode == LB_PO2C) {
      // Congestion-aware Po2C: score = queue_bytes/bw_gbps + ECN_EMA penalty
      m_rngState = m_rngState * 6364136223846793005ULL + 1442695040888963407ULL;
      size_t i1 = h % k;
      size_t i2 = size_t((m_rngState >> 32) % k);
      if (i2 == i1 && k > 1) i2 = (i1 + 1) % k;
      auto scorePort = [&](int p) -> double {
        double bw = PortBwGbps(p);
        double q = double(m_mmu->egress_bytes[p][qIndex]);
        double ecn = (p >= 0 && uint32_t(p) < kMaxPorts) ? m_ai4_portEcnEma[p] : 0.0;
        return (q / bw) + 40000.0 * ecn + (1000.0 / bw);
      };
      return (scorePort(nexthops[i1]) <= scorePort(nexthops[i2])) ? nexthops[i1] : nexthops[i2];
    }

    if (m_lbMode == LB_REPS) {
      // REPS: recycle clean path entropies; immediately evict flow off ECN-congested port
      uint64_t fkey = (uint64_t(ch.sip) << 32) ^ (uint64_t(ch.dip) << 16) ^ uint64_t(ch.udp.sport);
      size_t curIdx = m_repsFlowPort.count(fkey) ? (m_repsFlowPort[fkey] % k) : (h % k);
      int curPort = nexthops[curIdx];
      bool congested = (curPort >= 0 && uint32_t(curPort) < kMaxPorts &&
                        now_ns < m_ai4_portCongestedUntilNs[curPort]);
      if (congested) {
        size_t bestIdx = curIdx;
        double bestScore = 1e18;
        for (size_t j = 0; j < k; ++j) {
          int p = nexthops[j];
          bool pCong = (p >= 0 && uint32_t(p) < kMaxPorts && now_ns < m_ai4_portCongestedUntilNs[p]);
          double s = (pCong ? 1e9 : 0.0) + double(m_mmu->egress_bytes[p][qIndex]) / PortBwGbps(p);
          if (s < bestScore) {
            bestScore = s;
            bestIdx = j;
          }
        }
        if (bestIdx != curIdx) {
          m_repsEvictions++;
          curIdx = bestIdx;
        }
      }
      m_repsFlowPort[fkey] = curIdx;
      return nexthops[curIdx];
    }

    return nexthops[h % k];
  }

  uint32_t m_lbMode = LB_ECMP;
  uint32_t m_ai4_ecmpSeed = 0;
  uint64_t m_flowletGapNs = 50000ULL;
  uint64_t m_boltQThreshBytes = 4096ULL;
  uint64_t m_rngState = 0x9e3779b97f4a7c15ULL;

  std::unordered_map<uint32_t, std::vector<int>> m_ai4_rtTable;
  std::unordered_map<uint64_t, std::pair<uint64_t, size_t>> m_flowletTable;
  std::unordered_map<uint32_t, size_t> m_drillPrevBest;
  std::unordered_map<uint32_t, uint64_t> m_sprayCounter;
  std::unordered_map<uint64_t, size_t> m_repsFlowPort;

  uint64_t m_ai4_txBytes[kMaxPorts];
  uint32_t m_ai4_lastPktSize[kMaxPorts];
  uint64_t m_ai4_lastPktTs[kMaxPorts];
  double m_ai4_u[kMaxPorts];
  uint64_t m_ai4_portBytes[kMaxPorts];
  uint64_t m_ai4_portPkts[kMaxPorts];
  uint64_t m_ai4_portEcnMarks[kMaxPorts];
  double m_ai4_portEcnEma[kMaxPorts];
  uint64_t m_ai4_portCongestedUntilNs[kMaxPorts];
  double m_ai4_portWeight[kMaxPorts];

  uint64_t m_flowletSwitches = 0;
  uint64_t m_repsEvictions = 0;
  uint64_t m_sprayPackets = 0;
  uint64_t m_boltMarks = 0;
  uint64_t m_ai4_drops = 0;
};

NS_OBJECT_ENSURE_REGISTERED(Ai4NetSwitchNode);

// ---------------------------------------------------------------------------
// Extended RDMA Congestion Control Controller (cc_mode >= 11)
// ---------------------------------------------------------------------------
struct Ai4NetQpState {
  uint64_t min_rtt_ns = UINT64_MAX;
  uint64_t last_update_ns = 0;
  uint64_t first_ack_ns = 0;
  uint64_t ack_count = 0;
  uint64_t ecn_count = 0;
  uint64_t nack_count = 0;
};

struct Ai4NetCcHostCtx {
  Ptr<RdmaHw> hw;
  uint32_t node_id = 0;
  uint32_t cc_mode = 1;
  Ai4NetCcParams params;
  std::unordered_map<uint64_t, Ai4NetQpState> qp_state;
  uint64_t total_nacks = 0;
  uint64_t total_ecn_acks = 0;
};

class Ai4NetCcController {
public:
  static std::vector<Ai4NetCcHostCtx *> &Registry() {
    static std::vector<Ai4NetCcHostCtx *> reg;
    return reg;
  }

  static void ResetRegistry() {
    for (auto *p : Registry()) delete p;
    Registry().clear();
  }

  static void Install(NodeContainer &nodes, uint32_t extCcMode, const Ai4NetCcParams &params) {
    ResetRegistry();
    for (uint32_t i = 0; i < nodes.GetN(); ++i) {
      if (nodes.Get(i)->GetNodeType() != 0) continue;
      Ptr<RdmaDriver> drv = nodes.Get(i)->GetObject<RdmaDriver>();
      if (!drv || !drv->m_rdma) continue;
      auto *ctx = new Ai4NetCcHostCtx();
      ctx->hw = drv->m_rdma;
      ctx->node_id = i;
      ctx->cc_mode = extCcMode;
      ctx->params = params;
      Registry().push_back(ctx);
      for (size_t nic = 0; nic < drv->m_rdma->m_nic.size(); ++nic) {
        Ptr<QbbNetDevice> dev = drv->m_rdma->m_nic[nic].dev;
        if (!dev) continue;
        dev->m_rdmaReceiveCb = MakeBoundCallback(&Ai4NetCcController::OnReceiveStatic, ctx);
      }
    }
  }

  static int OnReceiveStatic(Ai4NetCcHostCtx *ctx, Ptr<Packet> p, CustomHeader &ch) {
    bool isAckOrNack = (ch.l3Prot == 0xFC || ch.l3Prot == 0xFD);
    bool isNack = (ch.l3Prot == 0xFD);
    uint8_t cnp = isAckOrNack ? ((ch.ack.flags >> qbbHeader::FLAG_CNP) & 1) : 0;

    Ptr<RdmaQueuePair> qp = nullptr;
    if (isAckOrNack) {
      qp = ctx->hw->GetQp(ch.sip, ch.ack.dport, ch.ack.pg);
      if (isNack) ctx->total_nacks++;
      if (cnp) ctx->total_ecn_acks++;
    }

    int rc = ctx->hw->Receive(p, ch);

    if (!isAckOrNack || ctx->cc_mode < 11 || qp == nullptr || qp->IsFinished()) {
      return rc;
    }

    uint64_t now_ns = Simulator::Now().GetTimeStep();
    uint64_t max_bps = qp->m_max_rate.GetBitRate();
    if (max_bps == 0) return rc;
    uint64_t cur_bps = qp->m_rate.GetBitRate();
    if (cur_bps == 0) cur_bps = max_bps;
    uint64_t min_bps = std::max<uint64_t>(100000000ULL, uint64_t(ctx->params.min_rate_gbps * 1e9));
    if (min_bps > max_bps) min_bps = max_bps / 10;

    uint64_t qkey = (uint64_t(qp->dip.Get()) << 32) ^ (uint64_t(qp->sport) << 16) ^ uint64_t(qp->m_pg);
    auto &st = ctx->qp_state[qkey];
    st.ack_count++;
    if (cnp) st.ecn_count++;
    if (isNack) st.nack_count++;
    if (st.first_ack_ns == 0) st.first_ack_ns = now_ns;

    uint64_t rtt_ns = 0;
    if (ch.ack.ih.ts > 0 && now_ns > ch.ack.ih.ts) {
      rtt_ns = now_ns - ch.ack.ih.ts;
      if (rtt_ns < st.min_rtt_ns) st.min_rtt_ns = rtt_ns;
    }
    double rtt_us = double(rtt_ns) / 1000.0;
    double min_rtt_us = (st.min_rtt_ns < UINT64_MAX) ? (double(st.min_rtt_ns) / 1000.0) : ctx->params.base_rtt_us;
    double base_rtt_us = std::max(1.0, std::min(min_rtt_us, ctx->params.base_rtt_us));
    double new_bps = double(cur_bps);

    // Rate-limit full RTT updates so per-packet ACKs don't collapse rate prematurely
    uint64_t update_interval_ns = std::max<uint64_t>(2000ULL, uint64_t(base_rtt_us * 500.0));
    bool rtt_elapsed = (st.last_update_ns == 0 || (now_ns - st.last_update_ns) >= update_interval_ns);

    if (ctx->cc_mode == 11) {
      // Swift (SIGCOMM'20): delay-based target RTT with AIMD
      double inflight_pkts = std::max(1.0, double(qp->snd_nxt - qp->snd_una) / 1000.0);
      double target_us = base_rtt_us + std::max(2.0, ctx->params.target_rtt_us - base_rtt_us) / std::sqrt(inflight_pkts);
      if (isNack) {
        new_bps = double(cur_bps) * 0.5;
        st.last_update_ns = now_ns;
      } else if (rtt_us > target_us && rtt_elapsed) {
        double mdf = std::min(0.5, ctx->params.rtt_md * (rtt_us - target_us) / std::max(1.0, rtt_us));
        new_bps = double(cur_bps) * (1.0 - mdf);
        st.last_update_ns = now_ns;
      } else if (rtt_elapsed) {
        new_bps = double(cur_bps) + ctx->params.ai_gbps * 1e9;
        st.last_update_ns = now_ns;
      }
    } else if (ctx->cc_mode == 12) {
      // Poseidon (NSDI'23): minimal path queuing delay + smooth multiplicative convergence
      double mpd_us = std::max(0.0, rtt_us - min_rtt_us);
      double util_ratio = double(cur_bps) / double(max_bps);
      double target_q_us = std::max(1.5, (ctx->params.target_rtt_us - base_rtt_us) * (1.2 - 0.8 * util_ratio));
      if (isNack) {
        new_bps = double(cur_bps) * 0.6;
        st.last_update_ns = now_ns;
      } else if (rtt_elapsed) {
        double err = (target_q_us - mpd_us) / std::max(1.0, target_q_us);
        err = std::max(-0.5, std::min(0.25, err));
        new_bps = double(cur_bps) * std::exp(0.35 * err);
        st.last_update_ns = now_ns;
      }
    } else if (ctx->cc_mode == 13) {
      // Bolt (EuroSys'23): sub-RTT explicit low-threshold queue feedback + proactive ramp
      if (isNack) {
        new_bps = double(cur_bps) * 0.5;
        st.last_update_ns = now_ns;
      } else if (cnp) {
        // Immediate sub-RTT surgical rate trim (no full-RTT wait)
        new_bps = double(cur_bps) * (1.0 - std::min(0.35, ctx->params.ecn_md * 0.6));
        st.last_update_ns = now_ns;
      } else if (rtt_elapsed) {
        new_bps = double(cur_bps) + ctx->params.ai_gbps * 1.4e9;
        st.last_update_ns = now_ns;
      }
    } else if (ctx->cc_mode == 14) {
      // Aeolus (SIGCOMM'20): first-RTT speculative full line rate + fast selective backoff
      bool in_first_rtt = (now_ns - qp->startTime.GetTimeStep()) < uint64_t(std::max(4.0, base_rtt_us * 1.5) * 1000.0);
      if (in_first_rtt && !isNack && !cnp) {
        new_bps = double(max_bps);
      } else if (isNack || cnp) {
        double cut = isNack ? 0.55 : (1.0 - ctx->params.ecn_md);
        new_bps = double(cur_bps) * cut;
        st.last_update_ns = now_ns;
      } else if (rtt_elapsed) {
        new_bps = double(cur_bps) + ctx->params.ai_gbps * 1.2e9;
        st.last_update_ns = now_ns;
      }
    } else if (ctx->cc_mode == 15) {
      // BFC (SIGCOMM'21): per-flow virtual-queue fair-share backpressure shielding short victim flows
      size_t active_qps = std::max<size_t>(1, ctx->hw->m_qpMap.size());
      double fair_bps = (double(max_bps) * ctx->params.target_u) / double(active_qps);
      bool is_short_flow = (qp->m_size <= 65536ULL);
      if (isNack) {
        new_bps = double(cur_bps) * 0.5;
        st.last_update_ns = now_ns;
      } else if (cnp || rtt_us > ctx->params.target_rtt_us) {
        if (is_short_flow) {
          // Shield short victim flows from heavy backoff
          new_bps = std::max(fair_bps, double(cur_bps) * 0.88);
        } else {
          // Aggressively throttle elephant flow toward fair share
          new_bps = std::min(double(cur_bps) * (1.0 - ctx->params.ecn_md), std::max(fair_bps, double(cur_bps) * 0.65));
        }
        st.last_update_ns = now_ns;
      } else if (rtt_elapsed) {
        new_bps = double(cur_bps) + ctx->params.ai_gbps * 1e9;
        st.last_update_ns = now_ns;
      }
    } else {
      // CC_MODE=99: RSI-CC Programmable Parameterized Control Law
      if (isNack) {
        new_bps = double(cur_bps) * 0.5;
        st.last_update_ns = now_ns;
      } else if (cnp && rtt_elapsed) {
        new_bps = double(cur_bps) * (1.0 - std::max(0.05, std::min(0.7, ctx->params.ecn_md)));
        st.last_update_ns = now_ns;
      } else if (rtt_us > ctx->params.target_rtt_us && rtt_elapsed) {
        new_bps = double(cur_bps) * (1.0 - std::max(0.05, std::min(0.6, ctx->params.rtt_md)));
        st.last_update_ns = now_ns;
      } else if (rtt_elapsed) {
        new_bps = double(cur_bps) + ctx->params.ai_gbps * 1e9;
        st.last_update_ns = now_ns;
      }
    }

    uint64_t clamped = uint64_t(std::max<double>(double(min_bps), std::min<double>(double(max_bps), new_bps)));
    if (clamped != cur_bps) {
      ctx->hw->ChangeRate(qp, DataRate(clamped));
    }
    return rc;
  }

  static void WriteLbAndCcStatsFile(const std::string &path, NodeContainer &nodes, uint32_t lbMode, uint32_t ccMode) {
    std::ofstream out(path);
    if (!out) return;
    uint64_t totalNacks = 0, totalEcnAcks = 0;
    for (auto *ctx : Registry()) {
      totalNacks += ctx->total_nacks;
      totalEcnAcks += ctx->total_ecn_acks;
    }
    out << "{\"lb_mode\":" << lbMode
        << ",\"cc_mode\":" << ccMode
        << ",\"total_nacks\":" << totalNacks
        << ",\"total_ecn_acks\":" << totalEcnAcks
        << ",\"switches\":[";
    bool first = true;
    for (uint32_t i = 0; i < nodes.GetN(); ++i) {
      if (nodes.Get(i)->GetNodeType() != 1) continue;
      Ptr<Ai4NetSwitchNode> sw = DynamicCast<Ai4NetSwitchNode>(nodes.Get(i));
      if (!sw) continue;
      if (!first) out << ",";
      first = false;
      sw->WriteStatsJson(out);
    }
    out << "]}\n";
  }
};

} // namespace ns3

#endif // AI4NET_EXT_H
