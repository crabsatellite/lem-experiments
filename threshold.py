"""Additional finite-run diagnostics for the paired experiment."""
import json
from measure import challenge

def main():
    rows=[]
    for h in (0.,.8):
        for f in (.01,.05,.10):
            days=[(challenge(20261227+i,.85,f,.05,h),challenge(20261227+i,.98,f,.05,h)) for i in range(500)]
            assert all(a[0]==b[0] and a[1][1]==b[1][1] for a,b in days)
            tp_min=min(x[1][0] for day in days for x in day)
            assert tp_min>0
            base=sum(x[0][3]>=.95 for x,_ in days)
            no_false=sum(x[1][1]==0 for x,_ in days)
            assert no_false==sum(x[1][3]>=.95 for x,_ in days)==sum(y[1][3]>=.95 for _,y in days)
            rows.append(dict(recovery=h,background=f,min_true=tp_min,no_false=no_false,unfiltered=base))
    print(json.dumps(dict(finite_diagnostics=rows),indent=2))

if __name__=="__main__":
    if not __debug__:raise RuntimeError("Run without -O")
    main()
