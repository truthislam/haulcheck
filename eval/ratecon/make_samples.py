# Makes 3 FAKE rate cons (PDF) + answer key. All names/numbers invented.
import json, sys
from reportlab.lib.pagesizes import letter
from reportlab.pdfgen import canvas

out = sys.argv[1]

samples = {
 "rc1_simple": {
  "lines": [
   "SUMMIT PEAK LOGISTICS LLC   MC# 912345   DOT# 3456789",
   "1200 Commerce Dr, Columbus, OH 43215   Ph (614) 555-0142   ap@summitpeak-fake.com",
   "RATE CONFIRMATION   Load # SPL-448812",
   "Carrier: Sample Trucking Inc  MC 111222",
   "Equipment: 53' Dry Van",
   "PICKUP 1: Acme Paper Co, 455 Mill Rd, Dayton, OH 45402",
   "   Appt: 11/24/2026 08:00-10:00 EST   PU# 77821",
   "DELIVERY 1: Big Box DC #12, 9800 Logistics Pkwy, Indianapolis, IN 46241",
   "   Appt: 11/24/2026 15:00 EST   PO# 4500123",
   "Commodity: Paper products   Weight: 38,500 lbs   Pallets: 22",
   "Line Haul (Flat): $1,150.00",
   "TOTAL CARRIER PAY: $1,150.00",
  ],
  "key": {"customer.name":"Summit Peak Logistics LLC","customer.mc_number":"912345","customer_ref":"SPL-448812",
          "equipment_type":"dry_van","rate_basis":"flat","linehaul_cents":115000,
          "total_rate_cents":115000,"weight_lbs":38500,"pallets":22,"hazmat":False,"stops.count":2,
          "stops.0.type":"pickup","stops.0.city":"Dayton","stops.1.type":"delivery","stops.1.city":"Indianapolis",
          "charges.sum_cents":0},
 },
 "rc2_multistop": {
  "lines": [
   "IRONGATE FREIGHT BROKERS INC      MC 778899 / USDOT 2233445",
   "Billing: billing@irongate-fake.com  (312) 555-0199",
   "LOAD CONFIRMATION #IG-20391     Customer Ref: WM-55120",
   "Equipment: Reefer 53'   Temp: 34F - 36F continuous",
   "Stop 1 PICKUP  Fresh Valley Farms, 210 Orchard Ln, Fresno, CA 93721  11/25/26 06:00 PST  Ref FV-901",
   "Stop 2 PICKUP  Coastal Produce, 18 Harbor St, Salinas, CA 93901  11/25/26 12:00 PST  Ref CP-332",
   "Stop 3 DELIVERY  Grocer Hub, 4400 Distribution Way, Phoenix, AZ 85043  11/26/26 07:00 MST  PO 88123",
   "Commodity: Fresh produce  Weight 41,200 lbs  Pieces 1,840",
   "Linehaul .......................... $2,600.00",
   "Fuel Surcharge .................... $  420.00",
   "Extra Stop (1) .................... $  100.00",
   "Lumper (reimbursable w/ receipt) .. $  175.00",
   "Total ............................. $3,295.00",
   "Detention $50/hr after 2 hrs free. Driver must send pulp temps at each pickup.",
  ],
  "key": {"customer.name":"Irongate Freight Brokers Inc","customer.mc_number":"778899","customer_ref":"IG-20391",
          "equipment_type":"reefer","rate_basis":"flat","linehaul_cents":260000,"fuel_surcharge_cents":42000,
          "total_rate_cents":329500,"temp_min_f":34,"temp_max_f":36,"weight_lbs":41200,"pieces":1840,"hazmat":False,
          "stops.count":3,"stops.0.type":"pickup","stops.0.city":"Fresno","stops.1.type":"pickup","stops.1.city":"Salinas",
          "stops.2.type":"delivery","stops.2.city":"Phoenix","charges.sum_cents":27500},
 },
 "rc3_permile": {
  "lines": [
   "BLUE RIVER TRANSPORT SERVICES   MC-605040",
   "Carrier Rate Agreement   Order No. BR-7730-A",
   "Equipment: Flatbed 48'   Tarps required (4' drop)",
   "Origin: Steelworks Supply, 77 Foundry Ave, Gary, IN 46402 - Load 11/27/2026 07:00-15:00 CST",
   "Destination: Ridge Construction Yard, 3100 Quarry Rd, Knoxville, TN 37914 - Deliver 11/28/2026 08:00 EST",
   "Rate: $2.85 per loaded mile x 512 miles = $1,459.20",
   "Tarp pay: $75.00",
   "Total: $1,534.20",
   "Commodity: Steel coils, 44,000 lbs, 6 pieces. HAZMAT: NO",
  ],
  "key": {"customer.name":"Blue River Transport Services","customer.mc_number":"605040","customer_ref":"BR-7730-A",
          "equipment_type":"flatbed","rate_basis":"per_loaded_mile","loaded_miles":512,
          "linehaul_cents":145920,"total_rate_cents":153420,"weight_lbs":44000,"pieces":6,"hazmat":False,
          "stops.count":2,"stops.0.type":"pickup","stops.0.city":"Gary","stops.1.type":"delivery","stops.1.city":"Knoxville",
          "charges.sum_cents":7500},
 },
}

keys = {}
for name, s in samples.items():
    c = canvas.Canvas(f"{out}/{name}.pdf", pagesize=letter)
    c.setFont("Helvetica", 9)
    y = 740
    for ln in s["lines"]:
        c.drawString(40, y, ln); y -= 16
    c.drawString(40, 60, "SAMPLE DOCUMENT - FICTITIOUS COMPANIES - FOR SOFTWARE TESTING ONLY")
    c.save()
    keys[name] = s["key"]
json.dump(keys, open(f"{out}/answer_key.json", "w"), indent=1)
print("made", len(keys))
