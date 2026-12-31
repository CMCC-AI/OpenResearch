import argparse
import json
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from bench.rsi_evidence import build, compare, validate_improvement

p=argparse.ArgumentParser(description='Offline RSI evidence preparation; no model or simulator calls')
s=p.add_subparsers(dest='command',required=True)
b=s.add_parser('build'); b.add_argument('--source',required=True); b.add_argument('--out',required=True)
c=s.add_parser('compare'); c.add_argument('--before',required=True); c.add_argument('--after',required=True)
c.add_argument('--before-variant'); c.add_argument('--after-variant'); c.add_argument('--out',required=True)
v=s.add_parser('validate-improvement'); v.add_argument('path')
a=p.parse_args()
if a.command=='build': print('Indexed configurations:',len(build(a.source,a.out)))
elif a.command=='compare': print('Compared configurations:',len(compare(a.before,a.after,a.out,a.before_variant,a.after_variant)))
else:
    validate_improvement(json.loads(Path(a.path).read_text(encoding='utf-8')))
    print('Valid improvement record')
