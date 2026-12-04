#!/usr/bin/env python3
"""
Zenoti -> Vihara booking system importer.

Reads the Zenoti exports in a folder and writes two files into that same folder:
  import-preview.md   what will be imported, with totals and anything that needs a person to check
  import.sql          the import itself, to paste into Supabase (SQL Editor). Nothing is written
                      to the database until that SQL is run.

The SQL is safe to run more than once: clients are skipped if their email/phone is already there,
gift cards if their code is already there, and bookings if that Zenoti invoice was already imported.

Files expected in the folder (names can vary, matched by keywords):
  clients*.xlsx / Guests*.xlsx         Guests -> Manage guests -> export
  gift_cards*.xlsx                     Reports -> Gift Cards (Date Type = Balance As On Date, Sale Date = All)
  appointments*.xlsx                   Reports -> Appointments (Date Type = Appointment Date). Several files allowed.
  collections*.csv / collections*.xlsx Reports -> Collections (Invoice Status = Open). Several files allowed.

Usage:
  python3 scripts/zenoti_import.py zenoti-import/practice [--from 2026-12-05]
    --from   only import bookings on or after this date (default: tomorrow)

Client details stay on this Mac. The zenoti-import/ folder is in .gitignore — never commit it.
"""
import csv, datetime as dt, glob, json, os, re, subprocess, sys
from collections import defaultdict

try:
    import openpyxl
except ImportError:
    sys.exit("This needs openpyxl:  python3 -m pip install --user openpyxl")

HERE = os.path.dirname(os.path.abspath(__file__))
PROJECT = os.path.dirname(HERE)

# ── Catalogue, staff and roster come straight from src/catalogue.js, so they can't drift ──────────
def load_catalogue():
    js = ("import * as c from './src/catalogue.js';"
          "const days=[];"
          "const start=new Date(Date.UTC(2026,10,1));"
          "for(let i=0;i<500;i++){const d=new Date(start.getTime()+i*86400000).toISOString().slice(0,10);"
          " for(const s of c.DEFAULT_STAFF) for(const l of [c.PARKDALE,c.DROMANA]) if(c.isRostered(s.id,l,d)) days.push([s.id,l,d]);}"
          "console.log(JSON.stringify({staff:c.DEFAULT_STAFF,cats:c.DEFAULT_CATEGORIES,addons:c.DEFAULT_ADDONS,"
          "PARKDALE:c.PARKDALE,DROMANA:c.DROMANA,hours:c.OPENING_HOURS,rostered:days}))")
    out = subprocess.run(["node", "--input-type=module", "-e", js], cwd=PROJECT,
                         capture_output=True, text=True, check=True).stdout
    return json.loads(out)

CAT = load_catalogue()
PARKDALE, DROMANA = CAT["PARKDALE"], CAT["DROMANA"]
LOC_NAME = {PARKDALE: "Parkdale", DROMANA: "Dromana"}
ROSTERED = {(s, l, d) for s, l, d in CAT["rostered"]}
STAFF_BY_FIRST = {s["name"].lower(): s for s in CAT["staff"]}
SERVICES = [s for c in CAT["cats"] for s in c["services"]]
ADDONS = CAT["addons"]

def norm(s):
    s = (s or "").lower()
    s = re.sub(r"\(\d+\s*min\)", "", s)
    s = s.replace("&", "and")
    return re.sub(r"[^a-z0-9]+", " ", s).strip()

def find_service(name):
    n = norm(name)
    n2 = re.sub(r"\bfor two\b", "", n).strip()
    for pool in (SERVICES, ADDONS):
        for s in pool:
            sn = norm(s["name"])
            if sn in (n, n2) or (len(sn) > 6 and (sn in n2 or n2 in sn)):
                return s
    return None

# ── Reading the Zenoti files ──────────────────────────────────────────────────────────────────────
def files(folder, *keywords, exts=(".xlsx",)):
    out = []
    for f in sorted(glob.glob(os.path.join(folder, "*"))):
        b = os.path.basename(f).lower()
        if b.startswith("~$") or not b.endswith(exts):
            continue
        if any(k in b for k in keywords):
            out.append(f)
    return out

def read_xlsx(path, first_header):
    """Zenoti puts title rows above the real column headings; find the heading row by its first column."""
    ws = openpyxl.load_workbook(path, read_only=True, data_only=True).worksheets[0]
    rows = list(ws.iter_rows(values_only=True))
    for i, r in enumerate(rows):
        if r and str(r[0] or "").strip() == first_header:
            head = [str(h).strip() if h is not None else "" for h in r]
            data = []
            for row in rows[i + 1:]:
                if not row or all(v in (None, "") for v in row):
                    continue
                if str(row[0] or "").strip().startswith("Total"):
                    continue
                data.append({head[j]: row[j] for j in range(min(len(head), len(row))) if head[j]})
            return data
    sys.exit(f"Couldn't find the '{first_header}' heading row in {os.path.basename(path)}")

def read_collections(path):
    if path.lower().endswith(".csv"):
        with open(path, newline="") as f:
            return [dict(r) for r in csv.DictReader(f)]
    rows = read_xlsx(path, "Collection Date")
    return [{"invoice_no": r.get("Invoice No"), "guest_code": r.get("Client Code") or "",
             "payment_type": r.get("Payment Type") or "", "amount_paid": r.get("Amount Paid") or 0,
             "due": r.get("Due") or 0} for r in rows]

def s(v):
    return "" if v is None else str(v).strip()

def money(v):
    try:
        return round(float(str(v).replace("$", "").replace(",", "")), 2)
    except (TypeError, ValueError):
        return 0.0

def au_date(v):
    if isinstance(v, (dt.datetime, dt.date)):
        return v if isinstance(v, dt.date) and not isinstance(v, dt.datetime) else v.date()
    v = s(v).split(" ")[0]
    for fmt in ("%d/%m/%Y", "%Y-%m-%d"):
        try:
            return dt.datetime.strptime(v, fmt).date()
        except ValueError:
            pass
    return None

def au_datetime(v):
    if isinstance(v, dt.datetime):
        return v
    for fmt in ("%d/%m/%Y %I:%M %p", "%d/%m/%Y %H:%M"):
        try:
            return dt.datetime.strptime(s(v), fmt)
        except ValueError:
            pass
    return None

def minutes(v):
    """Durations come as '1:30', '45', '1:15:00', '1:15:00.000' or a time object."""
    if isinstance(v, dt.time):
        return v.hour * 60 + v.minute
    if isinstance(v, dt.timedelta):
        return int(v.total_seconds() // 60)
    t = s(v).split(".")[0]
    if not t:
        return 0
    parts = [int(p) for p in t.split(":") if p.isdigit()]
    if len(parts) == 1:
        return parts[0]
    return parts[0] * 60 + parts[1]

def phone(v):
    d = re.sub(r"\D", "", s(v))
    if not d:
        return ""
    if d.startswith("61") and len(d) == 11:
        d = "0" + d[2:]
    if len(d) == 9 and d[0] in "234578":
        d = "0" + d
    if len(d) == 10 and d.startswith("04"):
        return f"{d[:4]} {d[4:7]} {d[7:]}"
    return d

def q(v):
    """SQL literal."""
    if v is None or v == "":
        return "null"
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return repr(round(v, 2))
    return "'" + str(v).replace("'", "''") + "'"

def proper(name):
    return " ".join(w[:1].upper() + w[1:] for w in s(name).split())

# ── Main ──────────────────────────────────────────────────────────────────────────────────────────
def main():
    args = sys.argv[1:]
    if not args:
        sys.exit(__doc__)
    folder = args[0]
    start_from = dt.date.today() + dt.timedelta(days=1)
    if "--from" in args:
        start_from = dt.date.fromisoformat(args[args.index("--from") + 1])

    report, checks, sql = [], [], []
    add = report.append

    def check(msg):
        checks.append(msg)

    # ── Clients ──
    cfiles = files(folder, "client", "guest")
    clients_raw = [r for f in cfiles for r in read_xlsx(f, "FirstName")]
    clients, seen_email, seen_phone = [], {}, {}
    skipped_noname = dup = 0
    for r in clients_raw:
        first, last = proper(r.get("FirstName")), proper(r.get("LastName"))
        if not re.search(r"[A-Za-z]", first + last):
            skipped_noname += 1
            continue
        if not first:
            first, last = last, ""
        email = s(r.get("Email")).lower()
        if email and not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email):
            email = ""
        ph = phone(r.get("Phone No"))
        key_e, key_p = email or None, ph or None
        if (key_e and key_e in seen_email) or (not key_e and key_p and key_p in seen_phone):
            dup += 1
            continue
        c = {"first": first, "last": last, "email": email, "phone": ph, "code": s(r.get("UserCode")),
             "last_visit": au_date(r.get("lastvisit")), "dob": au_date(r.get("DOB"))}
        clients.append(c)
        if key_e:
            seen_email[key_e] = c
        if key_p:
            seen_phone.setdefault(key_p, c)
    by_code = {c["code"]: c for c in clients if c["code"]}
    by_name = defaultdict(list)
    for c in clients:
        by_name[(c["first"] + " " + c["last"]).lower().strip()].append(c)

    # ── Collections (deposits) ──
    colfiles = files(folder, "collection", exts=(".csv", ".xlsx"))
    pay_by_inv = defaultdict(list)
    seen_pay = set()
    for f in colfiles:
        for r in read_collections(f):
            key = (s(r.get("invoice_no")), s(r.get("payment_type")), money(r.get("amount_paid")), s(r.get("payment_date")))
            if key in seen_pay:
                # Could be two real identical payments, or the same payment exported twice in overlapping
                # date ranges. Keep it (don't lose money), but ask a person to look.
                check(f"Invoice {key[0]}: two identical payments of ${key[2]:.2f} ({key[1]}) on {key[3] or 'the same day'} — "
                      "if the Collections exports overlap in dates, remove one and re-run")
            seen_pay.add(key)
            pay_by_inv[key[0]].append({"type": key[1], "paid": key[2], "due": money(r.get("due")),
                                       "code": s(r.get("guest_code"))})

    # ── Appointments ──
    afiles = files(folder, "appointment")
    appt_rows = [r for f in afiles for r in read_xlsx(f, "Appointment Date")]
    groups = defaultdict(list)
    seen_rows = set()
    skipped = defaultdict(int)
    for r in appt_rows:
        status = s(r.get("Status"))
        d = au_date(r.get("Appointment Date"))
        key = (s(r.get("Invoice No")), s(r.get("Service Name")), s(r.get("Start Time")), s(r.get("Therapist")))
        if key in seen_rows:
            continue  # overlapping export date ranges
        seen_rows.add(key)
        if status in ("Cancelled", "Deleted", "Closed", "No Show", "NoShow"):
            skipped[status] += 1
            continue
        if not d or d < start_from:
            skipped["before " + start_from.strftime("%-d %b %Y")] += 1
            continue
        groups[(key[0], s(r.get("Therapist")), d)].append(r)

    bookings = []
    for (inv, therapist, d), rows in groups.items():
        rows.sort(key=lambda r: (s(r.get("Room")) == "", -minutes(r.get("Scheduled Service Duration"))))
        main_row, extras = rows[0], rows[1:]
        start = au_datetime(main_row.get("Start Time"))
        dur = minutes(main_row.get("Scheduled Service Duration"))
        first = therapist.split()[0].lower() if therapist else ""
        staff = STAFF_BY_FIRST.get(first)
        b = {"inv": inv, "date": d, "start": start, "dur": dur, "therapist": therapist,
             "staff": staff, "service": s(main_row.get("Service Name")),
             "addons": [s(x.get("Service Name")) for x in extras], "room": s(main_row.get("Room")),
             "client_name": s(main_row.get("Client Name")), "booked": s(main_row.get("Booked Date")),
             "zstatus": s(main_row.get("Status")), "flags": []}
        if not staff:
            b["flags"].append(f"therapist '{therapist}' isn't in the new system")
        if not start or dur <= 0:
            b["flags"].append("start time or length missing")
            if start and dur <= 0:
                svc = find_service(b["service"])
                b["dur"] = dur = svc["duration"] if svc else 60
        # Location: Zenoti only has one centre, so work it out from the roster and opening hours
        def open_then(loc):
            h = CAT["hours"].get(loc, {}).get(str((d.weekday() + 1) % 7))
            if not h or not start:
                return False
            t0 = start.hour + start.minute / 60
            return h[0] <= t0 and t0 + dur / 60 <= h[1] + 0.01
        if staff:
            ds = d.isoformat()
            at_p = (staff["id"], PARKDALE, ds) in ROSTERED and open_then(PARKDALE)
            at_d = (staff["id"], DROMANA, ds) in ROSTERED and open_then(DROMANA)
            if at_d and not at_p:
                b["loc"] = DROMANA
            else:
                b["loc"] = PARKDALE
                if not at_p and not at_d:
                    why = ("isn't rostered" if (staff["id"], DROMANA, ds) not in ROSTERED and
                           (staff["id"], PARKDALE, ds) not in ROSTERED else "is rostered but it's outside opening hours")
                    b["flags"].append(f"{staff['name']} {why} on {d:%a %-d %b} at this time — check location (set to Parkdale)")
                elif at_p and at_d:
                    b["flags"].append("rostered at both locations that day — check location (set to Parkdale)")
        else:
            b["loc"] = PARKDALE
        # Price and deposit
        pays = pay_by_inv.get(inv, [])
        svc = find_service(b["service"])
        addon_objs = [find_service(a) for a in b["addons"]]
        # Each Zenoti invoice is one guest, so a "... for Two" line is priced as one person's treatment
        svc_price = (svc["price"] / 2 if svc.get("couples") else svc["price"]) if svc else 0
        cat_price = svc_price + sum(a["price"] for a in addon_objs if a)
        if pays:
            paid = round(sum(p["paid"] for p in pays), 2)
            due = min(p["due"] for p in pays)
            total = round(paid + due, 2)
            b["price_source"] = "Zenoti"
        else:
            paid, total = 0.0, float(cat_price)
            b["price_source"] = "menu price"
            if not svc:
                b["flags"].append(f"'{b['service']}' isn't on the new menu — price unknown, set to $0")
        if any(a is None for a in addon_objs):
            b["flags"].append("add-on not on the new menu: " + ", ".join(a for a, o in zip(b["addons"], addon_objs) if o is None))
        b["total"], b["paid"], b["pays"] = total, paid, pays
        if paid > total + 0.01:
            b["flags"].append(f"paid ${paid:.2f} is more than the total ${total:.2f}")
        # Client
        code = next((p["code"] for p in pays if p["code"]), "")
        if b["client_name"] == "Additional Guest":
            b["client"] = None
        elif code and code in by_code:
            b["client"] = by_code[code]
        else:
            matches = by_name.get(b["client_name"].lower().strip(), [])
            if len(matches) == 1:
                b["client"] = matches[0]
            elif matches:
                matches.sort(key=lambda c: c["last_visit"] or dt.date.min, reverse=True)
                b["client"] = matches[0]
                b["flags"].append(f"{len(matches)} clients called '{b['client_name']}' — used the most recent visitor, please check")
            else:
                b["client"] = {"first": proper(b["client_name"].split(" ")[0]),
                               "last": proper(" ".join(b["client_name"].split(" ")[1:])),
                               "email": "", "phone": "", "code": "", "new": True}
                b["flags"].append(f"'{b['client_name']}' isn't in the client list — added without contact details")
        bookings.append(b)

    # ── Online deposits: Zenoti holds them as prepaid cards (PPC) on the client's account ──
    # The deposit's invoice is usually the booking's invoice number + 1 (e.g. booking SR3163, deposit SR3164).
    num = lambda inv: int(re.sub(r"\D", "", s(inv)) or 0)
    pfiles = files(folder, "prepaid", exts=(".csv", ".xlsx"))
    ppcs, ppc_tiny = [], 0
    for f in pfiles:
        if f.lower().endswith(".csv"):
            with open(f, newline="") as fh:
                raw = [dict(r) for r in csv.DictReader(fh)]
        else:
            raw = [{"invoice_no": r.get("Invoice No"), "guest_code": r.get("Client Code") or r.get("Guest Code") or "",
                    "prepaid_card_no": r.get("Prepaid Card #"), "issue_type": r.get("Issue type"),
                    "value": r.get("Value"), "balance": r.get("Balance Value"), "client_name": r.get("Client Name"),
                    "sale_date": r.get("Sale Date"), "expiry": r.get("Expiry Date")} for r in read_xlsx(f, "Sale Center")]
        for r in raw:
            bal = money(r.get("balance"))
            if bal < 1:
                ppc_tiny += 1 if bal > 0 else 0
                continue
            it = s(r.get("issue_type"))
            ppcs.append({"inv": s(r.get("invoice_no")), "code": s(r.get("guest_code")), "no": s(r.get("prepaid_card_no")).upper(),
                         "deposit": it in ("1", "Deposit"), "value": money(r.get("value")) or bal, "balance": bal,
                         "name": proper(r.get("client_name")), "sold": au_date(r.get("sale_date")),
                         "expiry": au_date(r.get("expiry"))})
    credits = []
    for p in ppcs:
        mine = [b for b in bookings if b.get("client") and b["client"].get("code") and b["client"]["code"] == p["code"]]
        target = None
        if p["deposit"] and mine:
            target = next((b for b in mine if num(b["inv"]) == num(p["inv"]) - 1), None)
            if not target:
                free = [b for b in mine if not b.get("deposits") and not b["pays"]]
                target = free[0] if free else None
                if target:
                    target["flags"].append(f"deposit ${p['balance']:.2f} (prepaid card {p['no']}) matched by client, "
                                           f"not by invoice number — check it belongs to this booking")
        if target:
            target.setdefault("deposits", []).append(p)
            target["paid"] = round(target["paid"] + p["balance"], 2)
            if target["paid"] > target["total"] + 0.01:
                target["flags"].append(f"paid ${target['paid']:.2f} is more than the total ${target['total']:.2f}")
        else:
            c = by_code.get(p["code"])
            p["holder"] = (c["first"] + " " + c["last"]).strip() if c else (p["name"] or f"Zenoti client {p['code']}")
            p["why"] = ("online deposit with no upcoming booking found" if p["deposit"]
                        else "account credit carried over in Zenoti")
            credits.append(p)

    # Couples: an 'Additional Guest' booking at the same time links to the named guest's booking
    by_slot = defaultdict(list)
    for b in bookings:
        by_slot[(b["date"], b["start"])].append(b)
    for b in bookings:
        if b["client_name"] == "Additional Guest":
            partners = [x for x in by_slot[(b["date"], b["start"])] if x is not b and x["client_name"] != "Additional Guest"]
            # Zenoti creates the partner's invoice right next to the main guest's (e.g. SR3301 / SR3302)
            partners.sort(key=lambda x: (abs(num(x["inv"]) - num(b["inv"])), x["service"] != b["service"]))
            b["partner"] = partners[0] if partners else None
            if not partners:
                b["flags"].append("'Additional Guest' with no named partner at the same time")
    # Zenoti often takes the whole couple's deposit on one guest's invoice — say so on the other booking
    for b in bookings:
        p = b.get("partner")
        if p:
            p["partner_of"] = b
            for x, y in ((b, p), (p, b)):
                if x["paid"] == 0 and y["paid"] > 0:
                    x["shared_note"] = (f"Couple's deposit ${y['paid']:.2f} was paid on {y['client_name']}'s booking "
                                        f"({y['therapist'].split()[0]}) — check both at checkout.")
    bookings.sort(key=lambda b: (b["date"], b["start"] or dt.datetime.min, b["therapist"]))

    # ── Gift cards ──
    gfiles = files(folder, "gift")
    gift_rows = [r for f in gfiles for r in read_xlsx(f, "Sale Center")]
    today = dt.date.today()
    cards, gc_skipped, seen_codes = [], defaultdict(int), {}
    for r in gift_rows:
        code = s(r.get("Gift Card #")).upper()
        bal = money(r.get("Balance Value"))
        exp = au_date(r.get("Expiry Date"))
        status = s(r.get("Gift Card Status"))
        if bal <= 0:
            gc_skipped["no balance left"] += 1
            continue
        if exp and exp < today:
            gc_skipped["expired"] += 1
            continue
        if not code:
            gc_skipped["no card number"] += 1
            continue
        if code in seen_codes:
            seen_codes[code]["dupe"] = True
            gc_skipped["same card number twice (kept first)"] += 1
            continue
        c = {"code": code, "value": money(r.get("Value")), "balance": bal, "exp": exp,
             "buyer": proper(r.get("Client Name")), "sold": au_date(r.get("Sale Date")),
             "inv": s(r.get("Invoice No")), "type": s(r.get("Type")),
             "service": s(r.get("Services Part of Gift Card")) or s(r.get("Gift Card Name")), "status": status}
        if status and status.lower() not in ("active", "partially redeemed", "partially used"):
            check(f"Gift card {code}: status in Zenoti is '{status}' but it still has ${bal:.2f} on it — imported, please check")
        cards.append(c)
        seen_codes[code] = c

    # ── SQL ──
    method = lambda t: ("gift_voucher" if re.match(r"(gift|prepaid)", t, re.I) else
                        "cash" if t.lower().startswith("cash") else "eftpos")
    sql.append("-- Zenoti import, generated " + dt.datetime.now().strftime("%d %b %Y %H:%M"))
    sql.append("-- Paste into Supabase -> SQL Editor -> Run. Safe to run twice (already-imported rows are skipped).")
    sql.append("begin;")
    sql.append("\n-- Clients")
    for c in clients:
        note = "Imported from Zenoti" + (f" ({c['code']})" if c["code"] else "") + \
               (f", last visit {c['last_visit']:%d/%m/%Y}" if c.get("last_visit") else "")
        cond = []
        if c["email"]:
            cond.append(f"lower(email) = {q(c['email'])}")
        if c["phone"]:
            cond.append(f"phone = {q(c['phone'])}")
        if c["code"]:
            cond.append(f"notes like {q('%(' + c['code'] + ')%')}")
        where = " or ".join(cond) or "false"
        sql.append(
            "insert into clients (first_name, last_name, email, phone, date_of_birth, notes) "
            f"select {q(c['first'])}, {q(c['last'])}, {q(c['email'])}, {q(c['phone'])}, "
            f"{q(c['dob'].isoformat() if c.get('dob') else None)}, {q(note)} "
            f"where not exists (select 1 from clients where {where});")

    sql.append("\n-- Gift cards")
    for g in cards:
        note = f"Imported from Zenoti. Sold {g['sold']:%d/%m/%Y}" if g["sold"] else "Imported from Zenoti."
        note += f", invoice {g['inv']}" if g["inv"] else ""
        if g["type"] == "Service" and g["service"]:
            note += f". Service gift card: {g['service']}"
        sql.append(
            "insert into gift_cards (code, amount, remaining, recipient_name, purchaser_name, notes, expires_at, is_active) "
            f"select {q(g['code'])}, {q(g['value'] or g['balance'])}, {q(g['balance'])}, {q(g['buyer'] or 'Gift card holder')}, "
            f"{q(g['buyer'])}, {q(note)}, {q(g['exp'].isoformat() if g['exp'] else None)}, true "
            f"where not exists (select 1 from gift_cards where upper(code) = {q(g['code'])});")

    sql.append("\n-- Prepaid card balances with no upcoming booking -> kept as credit (gift card in the new system)")
    for p in credits:
        note = (f"Zenoti prepaid card {p['no']} ({p['why']}). " +
                (f"Bought {p['sold']:%d/%m/%Y}. " if p["sold"] and p["sold"].year > 2015 else "") +
                (f"Zenoti client {p['code']}. " if p["code"] else "") + "Check with the client before using.")
        exp = p["expiry"] if p["expiry"] and p["expiry"].year < 2050 else None
        sql.append(
            "insert into gift_cards (code, amount, remaining, recipient_name, purchaser_name, notes, expires_at, is_active) "
            f"select {q(p['no'])}, {q(p['value'])}, {q(p['balance'])}, {q(p['holder'])}, {q(p['holder'])}, {q(note)}, "
            f"{q(exp.isoformat() if exp else None)}, true "
            f"where not exists (select 1 from gift_cards where upper(code) = {q(p['no'])});")

    sql.append("\n-- Bookings")
    for b in bookings:
        tag = f"Zenoti {b['inv']}"
        start_sql = f"(timestamp {q(b['start'].strftime('%Y-%m-%d %H:%M'))} at time zone 'Australia/Melbourne')"
        end_sql = f"({start_sql} + interval '{b['dur']} minutes')"
        c = b.get("client")
        if c is None:
            client_sql = "null"
        elif c.get("email"):
            client_sql = f"(select id from clients where lower(email) = {q(c['email'])} order by created_at limit 1)"
        elif c.get("phone"):
            client_sql = f"(select id from clients where phone = {q(c['phone'])} order by created_at limit 1)"
        else:
            client_sql = (f"(select id from clients where lower(first_name) = lower({q(c['first'])}) "
                          f"and coalesce(lower(last_name),'') = lower({q(c['last'])}) order by created_at limit 1)")
        notes = f"Imported from {tag}." + (f" Booked {b['booked']}." if b["booked"] else "")
        if b.get("partner"):
            notes += f" Couples partner of {b['partner']['client_name']} ({b['partner']['therapist'].split()[0]})."
        if b.get("partner_of"):
            notes += f" Couples booking with Additional Guest ({b['partner_of']['therapist'].split()[0]})."
        if b.get("shared_note"):
            notes += " " + b["shared_note"]
        money_in = ([(p["paid"], method(p["type"]), "Zenoti: " + p["type"]) for p in b["pays"] if p["paid"] > 0] +
                    [(d["balance"], "credit", f"Zenoti online deposit (prepaid card {d['no']})") for d in b.get("deposits", [])])
        if money_in:
            notes += " Paid in Zenoti: " + "; ".join(f"${a:.2f} {ref.replace('Zenoti: ', '').replace('Zenoti ', '')}" for a, _, ref in money_in) + "."
        if b["flags"]:
            notes += " CHECK: " + "; ".join(b["flags"])
        addon_prices, addon_durs = [], []
        for a in b["addons"]:
            o = find_service(a)
            addon_prices.append(o["price"] if o else 0)
            addon_durs.append(o["duration"] if o else 0)
        main_dur = b["dur"] - sum(addon_durs) if b["dur"] - sum(addon_durs) > 0 else b["dur"]
        items = [(b["service"], main_dur)] + list(zip(b["addons"], addon_durs))
        main_price = max(0.0, b["total"] - sum(addon_prices))
        prices = [main_price] + addon_prices
        lines = []
        if c is not None and c.get("new"):
            lines.append(
                f"  insert into clients (first_name, last_name, notes) select {q(c['first'])}, {q(c['last'])}, "
                f"{q('Added during Zenoti import from booking ' + b['inv'] + ' — no contact details in Zenoti list')} "
                f"where not exists (select 1 from clients where lower(first_name) = lower({q(c['first'])}) "
                f"and coalesce(lower(last_name),'') = lower({q(c['last'])}));")
        lines.append(
            "  with a as (insert into appointments (location_id, client_id, staff_id, start_time, end_time, duration_mins, "
            "total_price, deposit_paid, status, staff_notes, booked_online) "
            f"select {q(b['loc'])}, {client_sql}, {q(b['staff']['id'] if b['staff'] else None)}, {start_sql}, {end_sql}, "
            f"{b['dur']}, {q(b['total'])}, {q(b['paid'])}, 'confirmed', {q(notes)}, false "
            f"where not exists (select 1 from appointments where staff_notes like {q('Imported from ' + tag + '.%')} "
            f"and staff_id is not distinct from {q(b['staff']['id'] if b['staff'] else None)}) returning id, client_id),\n"
            "  s as (insert into appointment_services (appointment_id, service_name, duration_mins, price, sort_order) "
            + " union all ".join(
                f"select a.id, {q(('Add-on: ' if i else '') + name)}, {d_}, {q(p)}, {i} from a"
                for i, ((name, d_), p) in enumerate(zip(items, prices))) + "),\n"
            "  i as (insert into invoices (appointment_id, client_id, subtotal, total, amount_paid, status, notes) "
            f"select a.id, a.client_id, {q(b['total'])}, {q(b['total'])}, {q(b['paid'])}, "
            f"{q('paid' if b['paid'] >= b['total'] and b['total'] > 0 else 'unpaid')}, {q('Zenoti invoice ' + b['inv'])} from a returning id)\n"
            + (f"  insert into payments (invoice_id, amount, method, reference) select i.id, v.amount, v.method, v.ref "
               f"from i cross join (values " + ", ".join(
                   f"({q(a)}::numeric, {q(m)}, {q(ref)})" for a, m, ref in money_in) + ") v(amount, method, ref);"
               if money_in else "  select 1 from i;"))
        sql.append(f"-- {b['date']:%a %-d %b %Y} {b['start']:%-I:%M%p} {b['therapist']} — {b['service']} ({b['inv']})")
        sql.extend(lines)
    sql.append("\ncommit;")

    # ── Preview report ──
    add(f"# Zenoti import preview\nMade {dt.datetime.now():%a %-d %b %Y, %-I:%M%p} from `{os.path.basename(os.path.abspath(folder))}`. "
        f"Nothing has been written to the booking system yet.\n")
    add("## Clients")
    add(f"- **{len(clients)}** clients to import (from {len(clients_raw)} rows in Zenoti)")
    add(f"- {dup} duplicates merged (same email or phone), {skipped_noname} skipped with no name")
    add(f"- {sum(1 for c in clients if c['email'])} have an email, {sum(1 for c in clients if c['phone'])} have a mobile\n")
    add("## Gift cards")
    total_bal = sum(g["balance"] for g in cards)
    add(f"- **{len(cards)}** gift cards with money left, total **${total_bal:,.2f}**")
    for k, v in gc_skipped.items():
        add(f"- {v} skipped: {k}")
    add("- Check this total against Zenoti → Reports → Gift Cards Liability (closing balance) on the same day.\n")
    add("## Upcoming bookings")
    add(f"- **{len(bookings)}** bookings from {start_from:%-d %b %Y} onwards "
        f"({sum(1 for b in bookings if b['loc'] == DROMANA)} at Dromana, {sum(1 for b in bookings if b['loc'] == PARKDALE)} at Parkdale)")
    add(f"- Deposits/payments found for **{sum(1 for b in bookings if b['pays'] or b.get('deposits'))}** "
        f"({sum(1 for b in bookings if b.get('deposits'))} online deposits from prepaid cards), "
        f"total paid ${sum(b['paid'] for b in bookings):,.2f}; balance to pay on the day ${sum(b['total'] - b['paid'] for b in bookings):,.2f}")
    for k, v in skipped.items():
        add(f"- {v} skipped: {k}")
    add("")
    if pfiles:
        add("## Prepaid card balances (online deposits and old account credit)")
        used = sum(len(b.get("deposits", [])) for b in bookings)
        add(f"- {len(ppcs)} prepaid cards with money on them, total ${sum(p['balance'] for p in ppcs):,.2f}"
            + (f" ({ppc_tiny} with only cents left ignored)" if ppc_tiny else ""))
        add(f"- {used} attached to upcoming bookings as their deposit")
        add(f"- **{len(credits)}** kept as credit (gift cards in the new system, code = the Zenoti prepaid card number), "
            f"total ${sum(p['balance'] for p in credits):,.2f}:")
        for p in credits:
            add(f"  - {p['holder']}: ${p['balance']:.2f} — {p['why']} ({p['no']})")
        add("")
    add("| Date | Time | Therapist | Location | Client | Treatment | Total | Paid | Price from |")
    add("|---|---|---|---|---|---|---|---|---|")
    for b in bookings:
        who = b["client_name"] + (f" (with {b['partner']['client_name']})" if b.get("partner") else "")
        tr = b["service"] + (" + " + ", ".join(b["addons"]) if b["addons"] else "")
        add(f"| {b['date']:%a %-d %b} | {b['start']:%-I:%M%p} | {b['therapist'].split()[0]} | {LOC_NAME[b['loc']]} | {who} | {tr} | "
            f"${b['total']:.2f} | ${b['paid']:.2f} | {b['price_source']} |")
    flagged = [b for b in bookings if b["flags"]]
    add("\n## Needs a person to check")
    if not flagged and not checks:
        add("Nothing — all clear.")
    for b in flagged:
        add(f"- **{b['date']:%a %-d %b} {b['start']:%-I:%M%p}, {b['therapist'].split()[0]}, {b['client_name']} ({b['inv']})**: " + "; ".join(b["flags"]))
    for c in checks:
        add(f"- {c}")
    unused = sorted(set(pay_by_inv) - {b["inv"] for b in bookings})
    if unused:
        add(f"\nPayments on open Zenoti invoices that don't match an upcoming booking (not imported, for your info): "
            + ", ".join(unused))

    with open(os.path.join(folder, "import-preview.md"), "w") as f:
        f.write("\n".join(report) + "\n")
    with open(os.path.join(folder, "import.sql"), "w") as f:
        f.write("\n".join(sql) + "\n")
    print(f"Clients {len(clients)} | gift cards {len(cards)} (${total_bal:,.2f}) | bookings {len(bookings)} | to check {len(flagged) + len(checks)}")
    print("Wrote import-preview.md and import.sql in", folder)

if __name__ == "__main__":
    main()
