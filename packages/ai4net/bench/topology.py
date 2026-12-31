import copy, math
import networkx as nx

KINDS=['leaf_spine','fat_tree','dual_rail','rail_optimized','fullmesh','fullmesh_routers','torus_routers']
def create(kind,n=8,bw=100,gpus_per_node=None,intra_bw_gbps=None):
    if n<2: raise ValueError('at least two ranks required')
    g=nx.Graph(); g.add_nodes_from(range(n),role='rank')
    next_id=n
    def switch(**attrs):
        nonlocal next_id
        s=next_id; next_id+=1; g.add_node(s,role='switch',**attrs); return s
    def edge(a,b,role='fabric',bw_val=None,lat_ns=500,**attrs):
        g.add_edge(a,b,bw_gbps=bw if bw_val is None else bw_val,latency_ns=lat_ns,role=role,**attrs)
    extra_meta={}
    if kind in ['leaf_spine','dual_rail']:
        # Four endpoints per rack; two leaf switches per rack in dual-rail.
        racks=max(2,math.ceil(n/4)); rails=2 if kind=='dual_rail' else 1
        for rail in range(rails):
            leaves=[switch() for _ in range(racks)]; spines=[switch(),switch()]
            per_rack=math.ceil(n/racks)
            for r in range(n): edge(r,leaves[min(r//per_rack,racks-1)],'access')
            for l in leaves:
                for s in spines: edge(l,s)
    elif kind=='rail_optimized':
        # Multi-NIC Rail-Optimized cluster: intra-node NVSwitch + per-rail Leaf + cross-rail Spines.
        if gpus_per_node is None:
            g_per_node = 8 if (n >= 16 and n % 8 == 0) else (4 if (n >= 8 and n % 4 == 0) else max(2, n // 2))
        else:
            g_per_node = int(gpus_per_node)
        if g_per_node < 2 or g_per_node > n:
            raise ValueError('gpus_per_node must be in 2..n')
        num_nodes = math.ceil(n / g_per_node)
        intra_bw = int(intra_bw_gbps) if intra_bw_gbps is not None else int(bw * 4)
        nvswitches = [switch(subrole='nvswitch', node_id=m) for m in range(num_nodes)]
        rail_leaves = [switch(subrole='rail_leaf', rail_id=k) for k in range(g_per_node)]
        spines = [switch(subrole='spine'), switch(subrole='spine')]
        for r in range(n):
            node_id, rail_id = r // g_per_node, r % g_per_node
            g.nodes[r]['node_id'] = node_id
            g.nodes[r]['rail_id'] = rail_id
            edge(r, nvswitches[node_id], role='nvlink', bw_val=intra_bw, lat_ns=150, node_id=node_id)
            edge(r, rail_leaves[rail_id], role='access', bw_val=bw, lat_ns=500, rail_id=rail_id)
        for k, leaf in enumerate(rail_leaves):
            for sp in spines:
                edge(leaf, sp, role='fabric', bw_val=bw, lat_ns=500, rail_id=k)
        extra_meta = {'gpus_per_node': g_per_node, 'num_nodes': num_nodes, 'rails': g_per_node, 'intra_bw_gbps': intra_bw}
    elif kind=='fat_tree':
        # Canonical k-ary three-tier Clos; choose smallest even k fitting n hosts.
        k=2
        while k**3//4<n:k+=2
        q=k//2; cores=[[switch() for _ in range(q)] for _ in range(q)]
        host=0
        for pod in range(k):
            leaves=[switch() for _ in range(q)]; aggs=[switch() for _ in range(q)]
            for leaf in leaves:
                for _ in range(q):
                    if host<n: edge(host,leaf,'access'); host+=1
                for a in aggs:edge(leaf,a)
            for j,a in enumerate(aggs):
                for core in cores[j]:edge(a,core)
    elif kind=='fullmesh':
        for i in range(n):
            for j in range(i+1,n):edge(i,j)
    elif kind in ['fullmesh_routers','torus_routers']:
        routers=[switch() for _ in range(n)]
        for r,s in enumerate(routers):edge(r,s,'access')
        if kind=='fullmesh_routers':
            for i in range(n):
                for j in range(i+1,n):edge(routers[i],routers[j])
        else:
            rows=math.isqrt(n)
            while n%rows:rows-=1
            cols=n//rows
            for r in range(rows):
                for c in range(cols):
                    a=routers[r*cols+c]
                    for b in [routers[((r+1)%rows)*cols+c],routers[r*cols+(c+1)%cols]]:
                        if a!=b:edge(a,b)
    else:raise ValueError(kind)
    return {'kind':kind,'n':n,'bw_gbps':bw,'g':g,'events':[],**extra_meta}

def scenario(t,name):
    t=copy.deepcopy(t); g=t['g']
    fabric=[(a,b) for a,b,d in g.edges(data=True) if d['role']=='fabric']
    if name=='degraded':
        if t.get('kind')=='rail_optimized':
            # Degrade Rail 0 (both rail_leaf access and spine fabric links) while keeping NVLink intact.
            affected=[(a,b) for a,b,d in g.edges(data=True) if d.get('rail_id')==0 and d.get('role') in ('access','fabric')]
            for a,b in affected:g[a][b]['bw_gbps']=25
            t['events']=[{'type':'rail_bandwidth','rail_id':0,'edges':affected,'new_gbps':25}]
        else:
            # Degrade all uplinks of the first rack, rather than one unused ECMP path.
            first=min(a for a,d in g.nodes(data=True) if d['role']=='switch')
            affected=[(a,b) for a,b in fabric if first in (a,b)]
            for a,b in affected:g[a][b]['bw_gbps']=25
            t['events']=[{'type':'bandwidth','edges':affected,'new_gbps':25}]
    elif name=='failed':
        for a,b in fabric:
            h=g.copy();h.remove_edge(a,b)
            if nx.is_connected(h):
                g.remove_edge(a,b);t['events']=[{'type':'link_down','edge':[a,b]}];break
        else:raise ValueError('no redundant fabric edge')
    elif name=='partitioned':
        removed=list(g.edges(0));g.remove_edges_from(removed)
        t['events']=[{'type':'isolate_rank','rank':0,'edges':removed}]
    elif name not in ['base','recovered']:raise ValueError(name)
    t['scenario']=name;return t

def export(t,path):
    g=t['g']; switches=[i for i,d in g.nodes(data=True) if d['role']=='switch']
    lines=[f'{len(g)} 1 0 {len(switches)} {g.number_of_edges()} A100',' '.join(map(str,switches))]
    for a,b,d in g.edges(data=True):
        lines.append(f'{a} {b} {d["bw_gbps"]}Gbps {d["latency_ns"]}ns 0')
    path.write_text('\n'.join(lines)+'\n')

def describe(t):
    return {k:v for k,v in t.items() if k!='g'} | {'nodes':[{'id':a,**d} for a,d in t['g'].nodes(data=True)],
      'links':[{'a':a,'b':b,**d} for a,b,d in t['g'].edges(data=True)]}

def from_description(desc):
    """Reconstruct an exact NetworkX topology dict from describe(t) output."""
    if isinstance(desc, dict) and isinstance(desc.get('g'), nx.Graph):
        return copy.deepcopy(desc)
    if not isinstance(desc, dict) or 'nodes' not in desc or 'links' not in desc:
        raise ValueError('invalid topology description')
    g = nx.Graph()
    for node in desc['nodes']:
        attrs = {k: copy.deepcopy(v) for k, v in node.items() if k != 'id'}
        g.add_node(node['id'], **attrs)
    for link in desc['links']:
        attrs = {k: copy.deepcopy(v) for k, v in link.items() if k not in ('a', 'b')}
        g.add_edge(link['a'], link['b'], **attrs)
    meta = {k: copy.deepcopy(v) for k, v in desc.items() if k not in ('nodes', 'links')}
    meta['g'] = g
    return meta
