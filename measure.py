"""Rebuild archived contingency tables and compare a pair of monitoring rules.
Offline. Python 3.10+, jsonschema 4.18+. Run in the unpacked archive.
"""
from pathlib import Path
import datetime,json,hashlib,random,statistics as st, itertools
from jsonschema import Draft202012Validator,FormatChecker

def read(name):
    return json.loads(Path(name).read_bytes())

def scores(tp,fp,fn):
    assert min(tp,fp,fn)>=0 and tp+fp and tp+fn
    return [tp/(tp+fp),tp/(tp+fn),2*tp/(2*tp+fp+fn)]

def summary(values):
    values=list(values)
    rows=list(zip(*values))
    return dict(n=len(values),means=[st.mean(r) for r in rows],
                pooled=scores(*[sum(r) for r in rows[:3]]))

def compare():
    r=read("04-multirun.json")["raw"]
    a=[r[k] for k in ["tp","fp","fn"]]
    assert all(len(z)==100 for z in a)
    tri=list(zip(*a))
    assert all(t+f==u for (t,_,f),u in zip(tri,r["et5_injected"]))
    return summary([[*t,*scores(*t)] for t in tri])

def pilot():
    p=read("06-real-world-pilot.json")
    ids={r['issue_number'] for r in p['sent_log']}
    assert len(ids)==len(p['sent_log'])==50 and sum(x['is_et5'] for x in p['sent_log'])==10
    return dict(issues=len(ids),flagged_issues=10,events=p["corroboration"]["total_records"],
        matches=p["corroboration"]["match_methods"],counts=p["corroboration"]["distribution"],
        alert_unit=p["et5_detection"],latency_ms=p["webhook_delivery"]["latency"],
        conditional_lower=0.025**(1/10))

def challenge(seed,sensitivity,false_acceptance,drop,recovery):
    # Common event ledger. A missing agent record is present by design for
    # both a genuine omission (18) and a background event (60).
    rng=random.Random(seed)
    ungated=[0,0,0]
    gated=[0,0,0]
    for i in range(200):
        lost,back,corroborate=[rng.random() for _ in range(3)]
        delivered=lost>=drop or back<recovery
        omission=i<18
        unmatched=i<78
        eligible=corroborate<(sensitivity if omission else false_acceptance)
        for a,ok in [(ungated,True),(gated,eligible)]:
            alarm=delivered and unmatched and ok
            if omission:a[0 if alarm else 2]+=1
            elif alarm:a[1]+=1
    return [[*t,*scores(*t)] for t in (ungated,gated)]

def sweep():
    out=[]
    for q,b,h in itertools.product([.85,.98],[.01,.05,.10],[0.,.80]):
        trials=[challenge(20261227+s,q,b,.05,h) for s in range(500)]
        raw,screened=map(summary,zip(*trials))
        pp=18*q/(18*q+60*b)
        out.append(dict(sensitivity=q,false_acceptance=b,recovery=h,base=raw,
            gated=screened,pop_precision=pp,pop_recall=q*(1-.05*(1-h)),
            max_false_acceptance=18*q/(19*60),
            exceptions_at_or_above_95=sum(v[1][3]>=.95 for v in trials)))
    return out

def validation():
    schema=read("exposure.schema.json")
    Draft202012Validator.check_schema(schema)
    v=Draft202012Validator(schema,format_checker=FormatChecker())
    tests=read("fixtures.json")
    for row in tests:
        ok=v.is_valid(row["record"])
        if ok:
            try:
                datetime.datetime.strptime(row["record"]["occurred_at"],"%Y-%m-%dT%H:%M:%SZ")
            except ValueError:
                ok=False
        assert ok==row["accept"],row["id"]
    return [r['id'] for r in tests]

if __name__=="__main__":
    if not __debug__: raise RuntimeError("Run without -O")
    result=dict(archives=compare(),pilot=pilot(),paired=sweep(),schema_fixtures=validation())
    print(json.dumps(result,sort_keys=True,indent=2,allow_nan=False))
