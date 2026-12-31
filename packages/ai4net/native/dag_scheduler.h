#ifndef BENCH_DAG_SCHEDULER_H
#define BENCH_DAG_SCHEDULER_H
#include <map>
#include <set>
#include <stdexcept>
#include <vector>

// Pure completion state machine: no clocks, models, networking or implicit order.
// Caller schedules each take_ready() result once, after its configured delay.
class DagScheduler {
 public:
  struct Node {
    std::vector<int> deps;
    unsigned long long qps;
  };
  explicit DagScheduler(const std::map<int, Node>& nodes) {
    if (nodes.empty()) throw std::runtime_error("empty DAG");
    for (const auto& entry : nodes) {
      if (!entry.second.qps) throw std::runtime_error("empty DAG stage");
      State state;
      state.deps = entry.second.deps;
      state.remaining = entry.second.qps;
      states_.emplace(entry.first, state);
      std::set<int> seen;
      for (int dep : state.deps)
        if (!nodes.count(dep) || dep == entry.first || !seen.insert(dep).second)
          throw std::runtime_error("invalid DAG dependency");
    }
    std::set<int> done;
    while (done.size() != nodes.size()) {
      bool progress = false;
      for (const auto& entry : nodes) if (!done.count(entry.first)) {
        bool ready = true;
        for (int dep : entry.second.deps) if (!done.count(dep)) ready = false;
        if (ready) { done.insert(entry.first); progress = true; }
      }
      if (!progress) throw std::runtime_error("cyclic DAG");
    }
  }
  std::vector<int> take_ready() {
    std::vector<int> ready;
    for (auto& entry : states_) {
      auto& state = entry.second;
      if (state.scheduled) continue;
      bool satisfied = true;
      for (int dep : state.deps) if (!states_.at(dep).done) satisfied = false;
      if (satisfied) { state.scheduled = true; ready.push_back(entry.first); }
    }
    return ready;
  }
  void start(int id) {
    auto& state = states_.at(id);
    if (!state.scheduled || state.started) throw std::runtime_error("invalid/duplicate DAG launch");
    state.started = true;
  }
  bool complete_qp(int id) {
    auto& state = states_.at(id);
    if (!state.started || state.done || !state.remaining)
      throw std::runtime_error("invalid/duplicate DAG completion");
    if (--state.remaining == 0) { state.done = true; return true; }
    return false;
  }
  bool done(int id) const { return states_.at(id).done; }
 private:
  struct State {
    std::vector<int> deps;
    unsigned long long remaining;
    bool scheduled = false, started = false, done = false;
  };
  std::map<int, State> states_;
};
#endif
