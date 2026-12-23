"""Writes test/fixtures from the desktop engine, so the web port can be compared with it.

    python test/make_golden.py OVERPASS.json     (needs shapely; run from web/)
"""
import gzip, json, math, random, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from parkloop.core import haversine_m, Route
from parkloop.parks import ParkGraph, generate_park_route
from parkloop.quality import bridge_edges, repeated_path_m, shared_path_fraction
from parkloop.safety import assess_way, assess_candidate_way, audit_route
from parkloop.loop_search import navigation_turn_count

CENTER, RADIUS = (32.0990, 34.8060), 1000
out = Path(__file__).parent / 'fixtures'
out.mkdir(exist_ok=True)


def near(geometry):
    return any(p and haversine_m(*CENTER, p['lat'], p['lon']) <= RADIUS for p in geometry)


elements = []
for el in json.loads(Path(sys.argv[1]).read_text())['elements']:
    geometry = el.get('geometry') or [p for m in el.get('members', []) for p in m.get('geometry', [])]
    if not near(geometry): continue
    slim = {k: el[k] for k in ('type', 'id', 'nodes', 'geometry', 'tags') if k in el}
    if 'members' in el: slim['members'] = [{'role': m.get('role'), 'geometry': m.get('geometry', [])} for m in el['members'] if m['type'] == 'way']
    elements.append(slim)

key = lambda e: f'{e[0]}-{e[1]}'
strict, loose = (ParkGraph(elements, park_only=False, include_unverified=v) for v in (False, True))
undirected = lambda g: {tuple(sorted((a, b))): d for a, n in g.edges.items() for b, d in n.items()}
rng = random.Random(7)
edges = undirected(loose)

routes = []
for seed, km in ((1, 3), (2, 4), (3, 5)):
    r = generate_park_route(CENTER, km * 1000, None, graph=loose, seed=seed)
    points = r.route.geometry
    index = {p: n for n, p in loose.points.items()}
    nodes = [index[p] for p in points]
    cut = ParkGraph(elements, park_only=False, include_unverified=True)
    blocked = bridge_edges(cut.edges)
    cut.edges = {a: {b: d for b, d in n.items() if tuple(sorted((a, b))) not in blocked} for a, n in cut.edges.items()}
    audit = audit_route(r.route, elements, include_unverified=True)
    # The same route as another program might export it: rounded, with a stray detour.
    rough = [(round(a, 6), round(b, 6)) for a, b in points]
    rough[len(rough) // 2] = (rough[len(rough) // 2][0] + .0004, rough[len(rough) // 2][1])
    rough_audit = audit_route(Route('r', [rough]), elements, include_unverified=True, include_major=True)
    routes.append(dict(km=km, points=points, distance=r.route.distance_m, green=r.park_fraction,
                       turns=navigation_turn_count(cut, nodes), repeated=repeated_path_m(points),
                       doubled=repeated_path_m(points + points[1:4]),
                       checked=audit.checked_m, unknown=audit.unknown_m, rejected=audit.rejected_m,
                       rough=rough, rough_checked=rough_audit.checked_m, rough_unknown=rough_audit.unknown_m, rough_rejected=rough_audit.rejected_m))

golden = dict(
    center=CENTER, radius=RADIUS,
    levels={str(e['id']): 0 if assess_way(e['tags']).allowed else 1 if assess_candidate_way(e['tags']).allowed
            else 2 if assess_candidate_way(e['tags'], include_major=True).allowed else 9
            for e in elements if e['type'] == 'way' and 'highway' in e.get('tags', {})},
    edges={key(e): [d, loose.park_edges[e]] for e, d in edges.items()},
    strict_edges=len(undirected(strict)),
    bridges=sorted(key(e) for e in bridge_edges(loose.edges)),
    strict_bridges=sorted(key(e) for e in bridge_edges(strict.edges)),
    routes=routes,
    shared=[[shared_path_fraction(a['points'], b['points']) for b in routes] for a in routes],
)
for name, data in (('yarkon.osm.json.gz', dict(elements=elements)), ('golden.json.gz', golden)):
    with gzip.GzipFile(out / name, 'wb', mtime=0) as f: f.write(json.dumps(data, separators=(',', ':')).encode())
print(len(elements), 'elements,', len(edges), 'edges,', [(r['km'], round(r['distance']), round(r['green'], 3), r['turns']) for r in routes])
