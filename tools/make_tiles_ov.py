#!/usr/bin/env python3
"""Overture parquet (Tashkent box) -> newline GeoJSON per layer for tippecanoe."""
import sys, json
import pyarrow.parquet as pq
from shapely import wkb
from shapely.geometry import mapping
IN, OUT, WITH_BLD = sys.argv[1], sys.argv[2], len(sys.argv) > 3
S, N, W, E = 41.05, 41.55, 68.95, 69.70
KIND = {'motorway': 'major', 'trunk': 'major', 'primary': 'major', 'secondary': 'medium', 'tertiary': 'medium',
        'unclassified': 'minor', 'residential': 'minor', 'living_street': 'minor', 'unknown': 'minor',
        'service': 'service', 'track': 'path', 'pedestrian': 'path'}
MZ = {'major': 9, 'medium': 11, 'minor': 12, 'service': 14, 'path': 14}
GREEN = {'park', 'grass', 'forest', 'meadow', 'orchard', 'cemetery', 'pitch', 'garden', 'golf_course', 'recreation_ground', 'village_green', 'allotments'}


def feat(f, layer, geom, props, minzoom=None):
    o = {'type': 'Feature', 'geometry': mapping(geom), 'properties': props, 'tippecanoe': {'layer': layer}}
    if minzoom is not None:
        o['tippecanoe']['minzoom'] = minzoom
    f.write(json.dumps(o, separators=(',', ':'), ensure_ascii=False) + '\n')


with open(OUT, 'w') as f:
    for r in pq.read_table(IN + '/segment.parquet', columns=['subtype', 'class', 'subclass', 'names', 'geometry', 'access_restrictions', 'road_flags']).to_pylist():
        g = wkb.loads(r['geometry'])
        if r['subtype'] == 'rail':
            feat(f, 'rail', g, {}, 11); continue
        k = KIND.get(r['class'])
        if not k or r['subclass'] in ('sidewalk', 'crosswalk'):
            continue
        p = {'kind': k}
        nm = (r['names'] or {}).get('primary')
        if nm: p['name'] = nm
        if any(a['access_type'] == 'denied' and (a['when'] or {}).get('heading') == 'backward' and not (a['when'] or {}).get('mode') for a in r['access_restrictions'] or []):
            p['oneway'] = 1
        feat(f, 'roads', g, p, MZ[k])
    for r in pq.read_table(IN + '/water.parquet').to_pylist():
        g = wkb.loads(r['geometry'])
        if g.geom_type in ('LineString', 'MultiLineString'):
            c = r['class']
            feat(f, 'waterway', g, {'kind': c}, 14 if c in ('ditch', 'drain', 'stream') else 11)
        elif g.geom_type in ('Polygon', 'MultiPolygon') and r['class'] not in ('swimming_pool',):
            feat(f, 'water', g, {}, 9 if g.area > 1e-5 else 12)
    for r in pq.read_table(IN + '/land_use.parquet').to_pylist():
        if r['class'] in GREEN or r['subtype'] in ('park', 'recreation'):
            g = wkb.loads(r['geometry'])
            if g.geom_type in ('Polygon', 'MultiPolygon'):
                feat(f, 'green', g, {}, 11 if g.area > 5e-6 else 13)
    for r in pq.read_table(IN + '/division.parquet').to_pylist():
        nm = (r['names'] or {}).get('primary')
        st = r['subtype']
        if not nm or st not in ('locality', 'neighborhood', 'macrohood', 'microhood'):
            continue
        g = wkb.loads(r['geometry'])
        if g.geom_type != 'Point':
            g = g.representative_point()
        feat(f, 'places', g, {'name': nm, 'kind': st}, {'locality': 10, 'macrohood': 11, 'neighborhood': 13, 'microhood': 14}[st])
    if WITH_BLD:
        for r in pq.read_table(IN + '/building.parquet').to_pylist():
            g = wkb.loads(r['geometry'])
            if g.area < 4e-9:  # ~ 35 m2
                continue
            feat(f, 'buildings', g, {}, 14)
