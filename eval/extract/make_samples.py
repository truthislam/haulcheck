# Makes 7 FAKE documents (one per non-rate-con extract kind) + answer_key.json.
# All names/numbers invented. Usage: python -I make_samples.py <outdir>
import json, sys, os
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas
from PIL import Image, ImageDraw, ImageFont

out = sys.argv[1]
os.makedirs(out, exist_ok=True)

def pdf(name, lines):
    c = canvas.Canvas(os.path.join(out, name), pagesize=letter)
    y = 740
    for ln in lines:
        c.setFont("Helvetica-Bold" if ln.isupper() else "Helvetica", 10)
        c.drawString(50, y, ln); y -= 16
    c.save()

def png(name, lines):
    img = Image.new("RGB", (620, 40 + 30 * len(lines)), "white")
    d = ImageDraw.Draw(img)
    try: f = ImageFont.truetype("C:/Windows/Fonts/consola.ttf", 20)
    except OSError: f = ImageFont.load_default()
    for i, ln in enumerate(lines): d.text((20, 20 + 30 * i), ln, fill="black", font=f)
    img.save(os.path.join(out, name))

key = {}

# 1. relay_statement (CSV)
with open(os.path.join(out, "relay_statement.csv"), "w", newline="") as fh:
    fh.write("Trip ID,Date,Origin,Destination,Miles,Linehaul,Fuel Surcharge,Other,Other Description\n")
    fh.write("T-1A2B3C4D,2026-11-09,MSP1 Shakopee MN,DSM5 Ankeny IA,245,612.50,98.00,0.00,\n")
    fh.write("T-5E6F7G8H,2026-11-10,DSM5 Ankeny IA,MSP1 Shakopee MN,245,590.00,98.00,45.00,Detention\n")
    fh.write("T-9J0K1L2M,2026-11-12,MSP1 Shakopee MN,FAR1 Fargo ND,240,575.25,96.00,0.00,\n")
    fh.write(",,,,,,,,\nStatement period,2026-11-08 to 2026-11-14,,,,,,,\nTotal paid,2114.75,,,,,,,\n")
key["relay_statement"] = {"file": "relay_statement.csv", "mime": "text/csv", "doc_type": "relay_statement", "checks": {
    "period_start": "2026-11-08", "period_end": "2026-11-14", "total_paid_cents": 211475, "trips.count": 3,
    "trips.0.trip_id": "T-1A2B3C4D", "trips.0.linehaul_cents": 61250, "trips.0.fuel_surcharge_cents": 9800,
    "trips.1.other_cents": 4500, "trips.2.miles": 240}}

# 2. fuel_receipt (PNG photo)
png("fuel_receipt.png", [
    "  NORTHSTAR TRAVEL PLAZA #417", "  2100 Hwy 10 W, Moorhead, MN", "",
    "  11/13/2026  14:32", "  Trans# 883104   Pump 07", "  Unit: 212   Odometer: 418332",
    "  Diesel #2   112.450 gal @ 3.799", "     Diesel total      $427.20",
    "  DEF          5.000 gal @ 3.999", "     DEF total          $20.00",
    "  Fleet discount       -$11.24", "  TOTAL               $435.96",
    "  Paid: COMDATA ****4412"])
key["fuel_receipt"] = {"file": "fuel_receipt.png", "mime": "image/png", "doc_type": "fuel_receipt", "checks": {
    "state": "MN", "city": "Moorhead", "unit_number": "212", "gallons": 112.45, "def_gallons": 5,
    "total_cents": 43596, "discount_cents": 1124, "odometer": 418332}}

# 3. fuel_statement (PDF)
pdf("fuel_statement.pdf", [
    "PRAIRIE FLEETCARD - TRANSACTION STATEMENT", "Account: Sample Trucking Inc   Period: 11/01/2026 - 11/15/2026", "",
    "Date        Unit  Driver        Location            ST  Gallons  Disc     Total",
    "11/03/2026  212   A. Hassan     Albert Lea          MN  98.200   $9.82    $372.18",
    "11/06/2026  212   A. Hassan     Clear Lake          IA  105.500  $10.55   $398.79",
    "11/11/2026  305   F. Warsame    Sioux Falls         SD  120.000  $12.00   $447.60",
    "", "Statement total: $1,218.57"])
key["fuel_statement"] = {"file": "fuel_statement.pdf", "mime": "application/pdf", "doc_type": "fuel_statement", "checks": {
    "period_start": "2026-11-01", "period_end": "2026-11-15", "total_cents": 121857, "rows.count": 3,
    "rows.0.state": "MN", "rows.1.gallons": 105.5, "rows.2.unit_number": "305", "rows.2.total_cents": 44760}}

# 4. expense_receipt (PNG photo, lumper)
png("lumper_receipt.png", [
    "  CAPSTONE UNLOADING SERVICES", "  Receipt # CU-55821", "  Date: 11/14/2026",
    "  Facility: Grocer Hub DC, Phoenix AZ", "  Carrier: Sample Trucking  Truck 305",
    "  Load / PO: 88123", "  Unload 26 pallets          $185.00", "  Paid by: Driver - cash",
    "  TOTAL                      $185.00"])
key["expense_receipt"] = {"file": "lumper_receipt.png", "mime": "image/png", "doc_type": "expense_receipt", "checks": {
    "spent_on": "2026-11-14", "category": "lumper", "total_cents": 18500, "payment_method": "cash",
    "unit_number": "305", "driver_paid": True}}

# 5. shop_invoice (PDF)
pdf("shop_invoice.pdf", [
    "IRON RANGE TRUCK & TRAILER REPAIR", "Invoice # IR-20488     Date: 11/10/2026",
    "Customer: Sample Trucking Inc   Unit: 212   VIN: 1XKYD49X0LJ123456   Odometer: 417905", "",
    "Work: Replace front brake chambers and slack adjusters, adjust brakes", "",
    "Labor  3.5 hrs @ $145.00 ............ $507.50",
    "Parts (2 chambers, 2 slack adjusters)  $612.40",
    "Shop supplies ....................... $35.00",
    "Sales tax on parts .................. $42.87",
    "INVOICE TOTAL ....................... $1,197.77"])
key["shop_invoice"] = {"file": "shop_invoice.pdf", "mime": "application/pdf", "doc_type": "shop_invoice", "checks": {
    "date": "2026-11-10", "invoice_number": "IR-20488", "unit_number": "212", "vin": "1XKYD49X0LJ123456",
    "odometer_miles": 417905, "labor_cents": 50750, "parts_cents": 61240, "other_cents": 7787, "total_cents": 119777}}

# 6. compliance_doc (PDF, medical card)
pdf("medical_card.pdf", [
    "MEDICAL EXAMINER'S CERTIFICATE", "(Commercial Driver Medical Certification)", "",
    "I certify that I have examined  Abdi Hassan  in accordance with the FMCSRs (49 CFR 391.41-391.49)",
    "and that I find this person qualified.", "",
    "Driver's License No.: H123-456-789-012   State: MN",
    "Date of examination / certificate issued: 03/18/2026",
    "Expiration date: 03/18/2028",
    "Medical Examiner: Dr. Jane Okafor   National Registry No.: 1234567890"])
key["compliance_doc"] = {"file": "medical_card.pdf", "mime": "application/pdf", "doc_type": "compliance_doc", "checks": {
    "doc_kind": "medical_card", "subject_name": "Abdi Hassan", "state": "MN",
    "issued_on": "2026-03-18", "expires_on": "2028-03-18"}}

# 7. factoring_remittance (PDF)
pdf("factoring_remittance.pdf", [
    "NORTHFIELD CAPITAL FACTORING - FUNDING SCHEDULE", "Client: Sample Trucking Inc   Schedule # NF-7731   Funded: 11/17/2026", "",
    "Invoice     Debtor                     Amount      Fee (3%)   Reserve (5%)",
    "INV-1041    Summit Peak Logistics      $1,150.00   $34.50     $57.50",
    "INV-1042    Irongate Freight Brokers   $2,875.00   $86.25     $143.75", "",
    "Gross: $4,025.00   Fees: $120.75   Reserve: $201.25", "NET WIRED: $3,703.00"])
key["factoring_remittance"] = {"file": "factoring_remittance.pdf", "mime": "application/pdf", "doc_type": "factoring_remittance", "checks": {
    "received_on": "2026-11-17", "reference": "NF-7731", "gross_cents": 402500, "fee_cents": 12075,
    "reserve_cents": 20125, "net_paid_cents": 370300, "invoices.count": 2, "invoices.1.amount_cents": 287500}}

json.dump(key, open(os.path.join(out, "answer_key.json"), "w"), indent=1)
print("wrote", len(key), "samples")
