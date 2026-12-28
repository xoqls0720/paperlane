#!/usr/bin/env python3
"""Paperlane review worker.

Runs inside a Sprite (or a local stand-in directory in sandbox mode). It reads
documents from a Box folder through the Sprites connector gateway, extracts
structured fields from invoices and contracts, checks them for arithmetic,
date, duplication and clause problems, and writes a JSON + Markdown report.

The Box credential never reaches this process: every Box call goes to the
gateway URL, and the gateway attaches the stored token.

Standard library only. Usage:
    python3 review_worker.py --job job.json
"""
import argparse
import datetime as dt
import io
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid
from decimal import Decimal, InvalidOperation

WORKER_VERSION = "1.0.0"
TEXT_EXT = {".txt", ".md", ".text"}
PDF_EXT = {".pdf"}
MONEY_TOLERANCE = Decimal("0.01")


# --------------------------------------------------------------------------
# Gateway client
# --------------------------------------------------------------------------
class GatewayError(Exception):
    def __init__(self, status, message):
        super().__init__(f"gateway HTTP {status}: {message}")
        self.status = status


class BoxGateway:
    """Minimal Box API client that talks only to the Sprites connector gateway."""

    def __init__(self, gateway_base, provider, connection_id, api_prefix="2.0", timeout=30):
        self.root = gateway_base.rstrip("/")
        self.provider = provider
        self.connection_id = connection_id
        self.api_prefix = api_prefix.strip("/")
        self.timeout = timeout
        self.calls = []

    def url(self, path):
        path = path.lstrip("/")
        parts = [self.root, self.provider, self.connection_id]
        # Uploads use the connector's separate /upload route, without the 2.0 prefix.
        if self.api_prefix and not path.startswith("upload/"):
            parts.append(self.api_prefix)
        parts.append(path)
        return "/".join(parts)

    def request(self, method, path, body=None, headers=None):
        url = self.url(path)
        req = urllib.request.Request(url, data=body, method=method, headers=headers or {})
        self.calls.append({"method": method, "path": "/" + path.lstrip("/")})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return resp.status, resp.read(), dict(resp.headers)
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", "replace")[:400]
            raise GatewayError(err.code, detail) from None

    def list_connectors(self):
        req = urllib.request.Request(self.root + "/list", method="GET")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as err:  # discovery is informative, not required
            return {"error": str(err)[:200]}

    def folder_items(self, folder_id):
        items, offset = [], 0
        while True:
            q = urllib.parse.urlencode({"limit": 100, "offset": offset, "fields": "id,name,type,size,modified_at"})
            _, raw, _ = self.request("GET", f"folders/{urllib.parse.quote(str(folder_id))}/items?{q}")
            data = json.loads(raw.decode("utf-8"))
            entries = data.get("entries", [])
            items.extend(entries)
            offset += len(entries)
            if not entries or offset >= int(data.get("total_count", offset)):
                return items

    def download(self, file_id):
        _, raw, _ = self.request("GET", f"files/{urllib.parse.quote(str(file_id))}/content")
        return raw

    def upload(self, folder_id, name, content, content_type="application/octet-stream"):
        boundary = "paperlane" + uuid.uuid4().hex
        attributes = json.dumps({"name": name, "parent": {"id": str(folder_id)}})
        buf = io.BytesIO()
        buf.write(f"--{boundary}\r\n".encode())
        buf.write(b'Content-Disposition: form-data; name="attributes"\r\n\r\n')
        buf.write(attributes.encode() + b"\r\n")
        buf.write(f"--{boundary}\r\n".encode())
        buf.write(f'Content-Disposition: form-data; name="file"; filename="{name}"\r\n'.encode())
        buf.write(f"Content-Type: {content_type}\r\n\r\n".encode())
        buf.write(content)
        buf.write(f"\r\n--{boundary}--\r\n".encode())
        try:
            status, raw, _ = self.request(
                "POST", "upload/files/content", buf.getvalue(),
                {"Content-Type": f"multipart/form-data; boundary={boundary}"},
            )
            return status, json.loads(raw.decode("utf-8"))
        except GatewayError as err:
            if err.status != 409:
                raise
            existing = self._find_in_folder(folder_id, name)
            if not existing:
                raise
            return self.upload_version(existing, name, content, content_type, boundary)

    def upload_version(self, file_id, name, content, content_type, boundary=None):
        boundary = boundary or ("paperlane" + uuid.uuid4().hex)
        buf = io.BytesIO()
        buf.write(f"--{boundary}\r\n".encode())
        buf.write(f'Content-Disposition: form-data; name="file"; filename="{name}"\r\n'.encode())
        buf.write(f"Content-Type: {content_type}\r\n\r\n".encode())
        buf.write(content)
        buf.write(f"\r\n--{boundary}--\r\n".encode())
        status, raw, _ = self.request(
            "POST", f"upload/files/{urllib.parse.quote(str(file_id))}/content", buf.getvalue(),
            {"Content-Type": f"multipart/form-data; boundary={boundary}"},
        )
        return status, json.loads(raw.decode("utf-8"))

    def add_comment(self, file_id, message):
        """Fallback write-back on api.box.com when the upload host is not reachable through the connector."""
        body = json.dumps({"item": {"type": "file", "id": str(file_id)}, "message": message[:9000]}).encode()
        status, raw, _ = self.request("POST", "comments", body, {"Content-Type": "application/json"})
        return status, json.loads(raw.decode("utf-8"))

    def _find_in_folder(self, folder_id, name):
        for item in self.folder_items(folder_id):
            if item.get("type") == "file" and item.get("name") == name:
                return item.get("id")
        return None


# --------------------------------------------------------------------------
# Text helpers
# --------------------------------------------------------------------------
def pdf_to_text(raw):
    if not shutil.which("pdftotext"):
        return None
    proc = subprocess.run(["pdftotext", "-layout", "-", "-"], input=raw, capture_output=True, timeout=30)
    if proc.returncode != 0:
        return None
    return proc.stdout.decode("utf-8", "replace")


def money(value):
    if value is None:
        return None
    text = str(value).strip()
    negative = text.startswith("(") and text.endswith(")")
    text = re.sub(r"[^0-9.\-]", "", text)
    if text in ("", "-", ".", "-."):
        return None
    try:
        amount = Decimal(text)
    except InvalidOperation:
        return None
    return -amount if negative else amount


def fmt_money(value):
    return None if value is None else f"{value:.2f}"


DATE_FORMATS = ["%Y-%m-%d", "%Y/%m/%d", "%d %B %Y", "%B %d, %Y", "%b %d, %Y", "%d %b %Y", "%m/%d/%Y"]


def parse_date(value):
    if not value:
        return None
    text = value.strip().rstrip(".")
    for fmt in DATE_FORMATS:
        try:
            return dt.datetime.strptime(text, fmt).date()
        except ValueError:
            continue
    return None


def field(text, *labels):
    for label in labels:
        m = re.search(rf"^[ \t]*{label}[ \t]*:[ \t]*(.+?)[ \t]*$", text, re.I | re.M)
        if m:
            return m.group(1).strip()
    return None


def classify(name, text):
    head = text[:1500].upper()
    if "INVOICE" in head or re.search(r"invoice", name, re.I):
        return "invoice"
    if re.search(r"\b(AGREEMENT|CONTRACT)\b", head) or re.search(r"agreement|contract", name, re.I):
        return "contract"
    return "other"


# --------------------------------------------------------------------------
# Extraction
# --------------------------------------------------------------------------
LINE_ITEM = re.compile(
    r"^\s*(?P<desc>.+?)\s*\|\s*(?P<qty>[\d.,]+)\s*\|\s*(?P<unit>[^|]+?)\s*\|\s*(?P<amount>[^|]+?)\s*$"
)


def extract_invoice(text):
    items = []
    for line in text.splitlines():
        m = LINE_ITEM.match(line)
        if not m:
            continue
        desc = m.group("desc").strip()
        if re.fullmatch(r"(description|item|details)", desc, re.I):
            continue
        items.append({
            "description": desc,
            "quantity": fmt_money(money(m.group("qty"))),
            "unit_price": fmt_money(money(m.group("unit"))),
            "amount": fmt_money(money(m.group("amount"))),
        })
    return {
        "vendor": field(text, "Vendor", "From", "Supplier", "Seller"),
        "bill_to": field(text, "Bill To", "Billed To", "Customer"),
        "invoice_number": field(text, "Invoice Number", r"Invoice No\.?", "Invoice #", "Invoice ID"),
        "issue_date": field(text, "Issue Date", "Invoice Date", "Date Issued", "Date"),
        "due_date": field(text, "Due Date", "Payment Due"),
        "currency": field(text, "Currency"),
        "purchase_order": field(text, "Purchase Order", "PO Number", "PO"),
        "line_items": items,
        "subtotal": fmt_money(money(field(text, "Subtotal", "Sub-total", "Sub Total"))),
        "tax": fmt_money(money(field(text, "Tax", "VAT", "Sales Tax"))),
        "total": fmt_money(money(field(text, "Total Due", "Amount Due", "Grand Total", "Total"))),
    }


def extract_contract(text):
    sig_a = field(text, "Signature Party A", "Signed by Party A", "Party A Signature")
    sig_b = field(text, "Signature Party B", "Signed by Party B", "Party B Signature")
    return {
        "title": next((l.strip() for l in text.splitlines() if l.strip()), None),
        "party_a": field(text, "Party A", "Between"),
        "party_b": field(text, "Party B", "And"),
        "effective_date": field(text, "Effective Date", "Start Date", "Commencement Date"),
        "end_date": field(text, "End Date", "Expiration Date", "Termination Date"),
        "auto_renewal": field(text, "Auto-Renewal", "Auto Renewal", "Automatic Renewal"),
        "renewal_notice_days": field(text, "Renewal Notice", "Notice Period", "Non-renewal Notice"),
        "payment_terms": field(text, "Payment Terms", "Payment"),
        "liability_cap": field(text, "Liability Cap", "Limitation of Liability"),
        "governing_law": field(text, "Governing Law", "Jurisdiction"),
        "signature_party_a": sig_a,
        "signature_party_b": sig_b,
    }


# --------------------------------------------------------------------------
# Checks
# --------------------------------------------------------------------------
def finding(doc, severity, code, message):
    return {"document": doc, "severity": severity, "code": code, "message": message}


def check_invoice(name, inv, as_of):
    out = []
    for key, label in [("vendor", "vendor"), ("invoice_number", "invoice number"), ("issue_date", "issue date"),
                       ("due_date", "due date"), ("total", "total")]:
        if not inv.get(key):
            out.append(finding(name, "high" if key in ("invoice_number", "total") else "medium",
                               "missing_field", f"Missing {label}."))

    line_sum = Decimal("0")
    lines_ok = bool(inv["line_items"])
    for item in inv["line_items"]:
        qty, unit, amount = money(item["quantity"]), money(item["unit_price"]), money(item["amount"])
        if qty is None or unit is None or amount is None:
            lines_ok = False
            out.append(finding(name, "medium", "line_unreadable", f"Line '{item['description']}' has an unreadable quantity, price or amount."))
            continue
        if abs(qty * unit - amount) > MONEY_TOLERANCE:
            out.append(finding(name, "medium", "line_amount_mismatch",
                               f"Line '{item['description']}': {qty} x {unit:.2f} = {qty * unit:.2f}, but the line shows {amount:.2f}."))
        line_sum += amount

    subtotal, tax, total = money(inv["subtotal"]), money(inv["tax"]), money(inv["total"])
    if lines_ok and subtotal is not None and abs(line_sum - subtotal) > MONEY_TOLERANCE:
        out.append(finding(name, "high", "subtotal_mismatch",
                           f"Line items add up to {line_sum:.2f}, but the subtotal says {subtotal:.2f}."))
    if subtotal is not None and total is not None:
        expected = subtotal + (tax or Decimal("0"))
        if abs(expected - total) > MONEY_TOLERANCE:
            out.append(finding(name, "high", "total_mismatch",
                               f"Subtotal {subtotal:.2f} + tax {(tax or Decimal('0')):.2f} = {expected:.2f}, but the total says {total:.2f}."))

    issue, due = parse_date(inv["issue_date"]), parse_date(inv["due_date"])
    if inv["issue_date"] and issue is None:
        out.append(finding(name, "low", "date_unreadable", f"Issue date '{inv['issue_date']}' could not be read."))
    if inv["due_date"] and due is None:
        out.append(finding(name, "low", "date_unreadable", f"Due date '{inv['due_date']}' could not be read."))
    if issue and due and due < issue:
        out.append(finding(name, "high", "due_before_issue", f"Due date {due} is before the issue date {issue}."))
    if due and as_of and due < as_of:
        out.append(finding(name, "medium", "overdue", f"Due {due}, which is before the review date {as_of}."))
    if inv["currency"] and not re.fullmatch(r"[A-Z]{3}", inv["currency"].strip()):
        out.append(finding(name, "low", "currency_format", f"Currency '{inv['currency']}' is not a 3-letter code."))
    return out


UNSIGNED = re.compile(r"^(unsigned|not signed|pending|none|n/?a|-+|\[.*\]|_+)$", re.I)


def check_contract(name, c):
    out = []
    for key, label in [("party_a", "Party A"), ("party_b", "Party B")]:
        if not c.get(key):
            out.append(finding(name, "high", "missing_party", f"Missing {label}."))
    eff, end = parse_date(c["effective_date"]), parse_date(c["end_date"])
    if not c["effective_date"]:
        out.append(finding(name, "medium", "missing_field", "Missing effective date."))
    if eff and end and end <= eff:
        out.append(finding(name, "high", "end_before_effective", f"End date {end} is not after the effective date {eff}."))
    for key, label in [("signature_party_a", "Party A"), ("signature_party_b", "Party B")]:
        value = c.get(key)
        if not value or UNSIGNED.match(value.strip()):
            out.append(finding(name, "high", "missing_signature", f"{label} signature is missing or unsigned."))
    if not c.get("liability_cap"):
        out.append(finding(name, "medium", "missing_liability_cap", "No limitation of liability clause found."))
    if not c.get("payment_terms"):
        out.append(finding(name, "low", "missing_payment_terms", "No payment terms found."))
    if not c.get("governing_law"):
        out.append(finding(name, "low", "missing_governing_law", "No governing law clause found."))
    renewal = (c.get("auto_renewal") or "").strip().lower()
    if renewal in ("yes", "true", "y") and not c.get("renewal_notice_days"):
        out.append(finding(name, "medium", "renewal_without_notice", "Auto-renews, but no renewal notice period is stated."))
    return out


def check_duplicates(documents):
    seen = {}
    out = []
    for doc in documents:
        if doc["kind"] != "invoice":
            continue
        number = (doc["fields"].get("invoice_number") or "").strip().upper()
        vendor = (doc["fields"].get("vendor") or "").strip().lower()
        if not number:
            continue
        seen.setdefault((vendor, number), []).append(doc["name"])
    for (vendor, number), names in seen.items():
        if len(names) > 1:
            for n in names:
                others = ", ".join(x for x in names if x != n)
                out.append(finding(n, "high", "duplicate_invoice_number",
                                   f"Invoice number {number} also appears in {others}."))
    return out


# --------------------------------------------------------------------------
# Report
# --------------------------------------------------------------------------
SEVERITY_ORDER = {"high": 0, "medium": 1, "low": 2}


def render_markdown(report):
    s = report["summary"]
    lines = [
        "# Paperlane review report",
        "",
        f"Generated: {report['generated_at']}  ",
        f"Review date: {report['as_of']}  ",
        f"Source folder: {report['source']['folder_id']} ({report['source']['mode']})  ",
        f"Documents reviewed: {s['documents']}  ",
        f"Findings: {s['high']} high, {s['medium']} medium, {s['low']} low",
        "",
        "## Findings",
        "",
    ]
    if report["findings"]:
        lines += ["| Severity | Document | Check | Detail |", "| --- | --- | --- | --- |"]
        for f in report["findings"]:
            msg = f["message"].replace("|", "\\|")
            lines.append(f"| {f['severity']} | {f['document']} | {f['code']} | {msg} |")
    else:
        lines.append("No problems found.")
    lines += ["", "## Documents", ""]
    for d in report["documents"]:
        lines.append(f"### {d['name']} ({d['kind']})")
        lines.append("")
        for k, v in d["fields"].items():
            if k == "line_items":
                continue
            if v:
                lines.append(f"- {k.replace('_', ' ')}: {v}")
        if d["fields"].get("line_items"):
            lines += ["", "| Description | Qty | Unit price | Amount |", "| --- | --- | --- | --- |"]
            for it in d["fields"]["line_items"]:
                lines.append(f"| {it['description']} | {it['quantity']} | {it['unit_price']} | {it['amount']} |")
        lines.append("")
    if report["skipped"]:
        lines += ["## Skipped", ""]
        lines += [f"- {x['name']}: {x['reason']}" for x in report["skipped"]]
        lines.append("")
    return "\n".join(lines)


def run(job):
    log = []

    def note(msg):
        log.append({"at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), "message": msg})

    box = BoxGateway(
        job["gateway_base"], job.get("provider", "box"), job["connection_id"], job.get("api_prefix", "2.0")
    )
    folder_id = str(job.get("folder_id", "0"))
    as_of = parse_date(job.get("as_of")) or dt.date.today()
    discovery = box.list_connectors()
    note(f"Connector discovery returned {'an error' if 'error' in discovery else 'a list'}.")

    entries = box.folder_items(folder_id)
    note(f"Listed folder {folder_id}: {len(entries)} items.")
    documents, skipped = [], []
    for entry in entries:
        if entry.get("type") != "file":
            continue
        name = entry.get("name", "")
        ext = os.path.splitext(name)[1].lower()
        if name.startswith("paperlane-review-report"):
            continue
        if ext not in TEXT_EXT | PDF_EXT:
            skipped.append({"name": name, "reason": "unsupported file type"})
            continue
        raw = box.download(entry["id"])
        if ext in PDF_EXT:
            text = pdf_to_text(raw)
            if text is None:
                skipped.append({"name": name, "reason": "PDF text extraction unavailable (pdftotext missing or failed)"})
                continue
        else:
            text = raw.decode("utf-8", "replace")
        kind = classify(name, text)
        if kind == "invoice":
            fields = extract_invoice(text)
        elif kind == "contract":
            fields = extract_contract(text)
        else:
            fields = {}
        documents.append({"id": entry["id"], "name": name, "kind": kind, "bytes": len(raw), "fields": fields, "text": text})
        note(f"Read {name} ({kind}, {len(raw)} bytes).")

    findings = []
    for d in documents:
        if d["kind"] == "invoice":
            findings += check_invoice(d["name"], d["fields"], as_of)
        elif d["kind"] == "contract":
            findings += check_contract(d["name"], d["fields"])
        else:
            findings.append(finding(d["name"], "low", "unclassified", "Not recognized as an invoice or contract."))
    findings += check_duplicates(documents)
    findings.sort(key=lambda f: (SEVERITY_ORDER[f["severity"]], f["document"], f["code"]))

    for d in documents:
        d["findings"] = [f for f in findings if f["document"] == d["name"]]
        d["excerpt"] = d.pop("text")[:1200]

    summary = {
        "documents": len(documents),
        "invoices": sum(1 for d in documents if d["kind"] == "invoice"),
        "contracts": sum(1 for d in documents if d["kind"] == "contract"),
        "high": sum(1 for f in findings if f["severity"] == "high"),
        "medium": sum(1 for f in findings if f["severity"] == "medium"),
        "low": sum(1 for f in findings if f["severity"] == "low"),
        "skipped": len(skipped),
    }
    report = {
        "worker_version": WORKER_VERSION,
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "as_of": as_of.isoformat(),
        "source": {"folder_id": folder_id, "mode": job.get("mode", "sprite"), "provider": box.provider},
        "summary": summary,
        "documents": documents,
        "findings": findings,
        "skipped": skipped,
        "published": [],
    }
    markdown = render_markdown(report)

    if job.get("publish"):
        out_folder = str(job.get("report_folder_id") or folder_id)
        for fname, content, ctype in [
            ("paperlane-review-report.md", markdown.encode(), "text/markdown"),
            ("paperlane-review-report.json", json.dumps(report, indent=2).encode(), "application/json"),
        ]:
            try:
                status, data = box.upload(out_folder, fname, content, ctype)
                entries_out = data.get("entries", [data]) if isinstance(data, dict) else []
                fid = entries_out[0].get("id") if entries_out else None
                report["published"].append({"name": fname, "status": status, "file_id": fid})
                note(f"Wrote {fname} to folder {out_folder}.")
            except GatewayError as err:
                target = next((d["id"] for d in documents if d["kind"] != "other"), documents[0]["id"] if documents else None)
                if fname.endswith(".md") and target:
                    try:
                        status, data = box.add_comment(target, "Paperlane review report\n\n" + markdown)
                        report["published"].append({"name": fname, "status": status, "method": "comment", "file_id": target,
                                                    "comment_id": data.get("id") if isinstance(data, dict) else None})
                        note(f"Upload was refused ({err}); posted the report as a comment instead.")
                        continue
                    except GatewayError as err2:
                        err = err2
                report["published"].append({"name": fname, "error": str(err)})
                note(f"Could not write {fname}: {err}")

    report["box_calls"] = box.calls
    report["log"] = log
    return report, markdown


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--job", required=True)
    parser.add_argument("--out", default="report.json")
    parser.add_argument("--markdown", default="report.md")
    args = parser.parse_args()
    with open(args.job, encoding="utf-8") as fh:
        job = json.load(fh)
    try:
        report, markdown = run(job)
    except GatewayError as err:
        print(json.dumps({"error": str(err), "status": err.status}), file=sys.stderr)
        return 2
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
    with open(args.markdown, "w", encoding="utf-8") as fh:
        fh.write(markdown)
    print(json.dumps({"ok": True, "summary": report["summary"]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
