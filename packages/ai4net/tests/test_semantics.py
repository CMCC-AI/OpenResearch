import copy,unittest
from bench.algorithms import ALGORITHMS,generate
from bench.topology import create,scenario
from bench.verify import validate
from bench.solvers import synthesize

class ValidationTests(unittest.TestCase):
    def test_baselines(self):
        for n in [2,3,4,5,8,16]:
            for op,algorithms in ALGORITHMS.items():
                for algo in algorithms:
                    if n&(n-1) and algo in ['recursive_doubling','recursive_halving','rabenseifner']:continue
                    with self.subTest(n=n,op=op,algo=algo):
                        p=generate(op,algo,n,65536*n)
                        r=validate(p,create('leaf_spine',n));self.assertTrue(r['valid'],r['errors'][:5])
    def test_missing_transfer_rejected(self):
        t=create('leaf_spine',4);p=generate('allgather','ring',4,65536)
        p['stages'][0].pop();self.assertFalse(validate(p,t)['valid'])
    def test_forged_data_rejected(self):
        t=create('leaf_spine',4);p=generate('allgather','ring',4,65536)
        p['stages'][0][0]['data']['0:0']=[3];self.assertFalse(validate(p,t)['valid'])
    def test_double_reduction_rejected(self):
        t=create('leaf_spine',4);p=generate('allreduce','ring',4,65536)
        p['stages'][0].append(copy.deepcopy(p['stages'][0][0]));self.assertFalse(validate(p,t)['valid'])
    def test_disconnected_rejected(self):
        t=scenario(create('leaf_spine',4),'partitioned');p=generate('allgather','ring',4,65536)
        self.assertFalse(validate(p,t)['valid'])
    def test_shared_solver_model(self):
        for backend in ['cp_sat','highs_milp','z3']:
            with self.subTest(backend=backend):
                t=create('fullmesh_routers',4);p,r=synthesize(t,65536,backend,15)
                self.assertIsNotNone(p,r);self.assertTrue(validate(p,t)['valid'])
                self.assertEqual(r['horizon'],2);self.assertTrue(r['minimum_horizon_proven'])
if __name__=='__main__':unittest.main()
