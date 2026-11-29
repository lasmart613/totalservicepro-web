<!-- DRAFT ONLY. Not sent. Laser Service Insider, Issue #1 (sample). -->
<!-- Price comps: eBay sold listings Aug 30 - Nov 28, 2026, from ebay-comps-2026-11.md. -->

# Laser Service Insider — Issue #1

Fault fixes, recalls, and used-laser prices for clinic owners and field techs. Five-minute read.

---

## 1. Fault fix of the week

### Candela GentleLase / GentleMax: Fault 15.1 (low fiber transmission)

**Symptom:** Calibration fails with 15.1, or the laser can't reach the set fluence. Aiming beam may look dim or patchy.

**What's going on:** During calibration the system compares energy going into the fiber with energy coming out at the handpiece. Dirty optics or a damaged fiber drop that ratio. The GentleLase operator's manual says the software prompts you to clean the slider window when transmission drops below 75%.

**Fix steps:**
1. Read the actual number. In Laser Variable Mode (wrench button > LVM) look for XM / TM %.
2. **Above ~60%:** clean or replace the handpiece slider window and distance-gauge window, then **recalibrate**. The manual warns that skipping calibration after a window change can deliver *more* fluence than the screen shows.
3. **0% or near it:** broken fiber. Pull the delivery system, hold the machine end to a light, and look through the handpiece end. No light means the fiber is broken.
4. Break a few inches from the proximal (machine) end: swap the delivery system. Damage **on** the proximal face: new fiber **plus** have the fiber focus lenses inspected and realigned, or the new fiber will burn quickly.
5. Prevention: keep fiber bends at a radius of 6 in (15 cm) or more, and check the aiming beam on white paper before every session.

Manuals in the RepairPlanet library: *GentleLASE Operator's Manual 8501-00-1500 Rev G*, *GentleMax Pro Calibration and LVM Screen Instructions*, *GentleMAX Pro Service Manual* → [repairplanet.net](https://repairplanet.net)

Sources: [MedWrench thread 153284](https://www.medwrench.com/thread/153284/15-1-error) · [MedWrench thread 141073](https://www.medwrench.com/thread/141073/error-code-15-1) · [Medica Parts](https://www.medicaparts.com/post/candela-gentle-lase-max-pro-fault-15-1) · [GentleLase operator's manual (public copy)](http://www.frankshospitalworkshop.com/equipment/documents/various_equipment/user_manuals/various/Candela%20GentleLase%20Dermatology%20Laser%20-%20User%20manual.pdf)

### Palomar StarLux 300/500: Error 054 / 001-54 (excess flashlamp coolant pressure)

**Symptom:** The unit throws 054 (StarLux 500 shows it as 001-54) and won't fire. Error 053 is the same fault on the handpiece/chill-tip coolant circuit.

**Likely causes:** A restriction in the handpiece coolant path. Common spots are clogged apertures in the chill tip or lamp housing, or coolant lines that were swapped on a previous repair. Less often, the pressure sensor itself has failed.

**Fix steps:**
1. Rule out the base. Swap in a known-good handpiece if you have one. If the fault follows the handpiece, the problem is in the handpiece.
2. Confirm the lamp and chill-tip lines weren't crossed at the last repair.
3. Strip and clean the chill-tip and lamp-housing passages. The apertures are tiny and clog easily.
4. If the circuit flows freely and the code persists, swap the 053 and 054 pressure sensors. If the code moves with the sensor, replace the sensor.
5. Replace filters and top off with distilled or DI water only. Never bypass a flow or pressure interlock to get through a clinic day.

Manuals in the RepairPlanet library: *StarLux 300 Service Manual Rev X2*, *StarLux 500 (Palomar) Technical Service Manual* → [repairplanet.net](https://repairplanet.net)

Sources: [MedWrench thread 240739](https://www.medwrench.com/thread/240739/high-pressure-error-054) · [VMS Biomedical Palomar code list](https://www.vmsbiomedical.com/service-resource/error-codes/palomar-error-codes)

> **Safety:** These notes are for trained service personnel. Follow OEM service procedures and your facility's laser safety program: wavelength-rated eyewear, interlocks in place, and a key-controlled area. Lockout/tagout and bleed down capacitors and HV before opening a console. When in doubt, call the OEM or a qualified engineer. Laser Service Insider is not affiliated with any manufacturer.

---

## 2. FDA recalls & safety notices

All Class II, from openFDA's device recall and enforcement data (last updated 2026-11-18).

- **Lutronic DermaV (532/1064 nm), Z-3110-2026.** Initiated 2026-08-06, posted 2026-09-04. Running higher 1064 nm fluences with the current cryogen parameters may cause a spark or loud noise and a possible patient burn. The firm sent revised cryogen parameters and told customers to stop using the old ones. 1,065 units worldwide. Status: open. [FDA record](https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfRES/res.cfm?id=221941)
- **Lutronic CLARITY II (model 1110200210), Z-1558-2026.** Initiated 2026-01-27, posted 2026-03-12. Reports of sparking or popping and possible patient burns. 1,525 units worldwide. Status: open. [FDA record](https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfRES/res.cfm?id=218483)
- **Lutronic XERF Effector 60 (RF), Z-0146-2026.** Initiated 2025-09-04, posted 2025-10-14. Manufacturing defects in units built 4/1/25 to 8/20/25 may on rare occasions cause adverse events. Stop use and return affected units. 7,490 units. Status: open. [FDA record](https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfRES/res.cfm?id=216122)
- **Leaseir MHR Xcell (MHR 110-b), Z-1130-2026.** Initiated 2025-12-15. The console label is missing the "DANGER" symbol, and replacement labels were sent. 2 US units. Status: completed. [FDA record](https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfRES/res.cfm?id=217791)

**Tech tip:** If you service DermaV or Clarity II, ask the clinic whether they got the letter and are running the revised parameters. Note it on your service report.

---

## 3. Used-laser price watch

eBay sold listings from Aug 30 to Nov 28, 2026. Prices are USD before shipping. **BO** means the seller accepted a Best Offer. eBay hides the accepted amount, so a BO price is the **listed price, which is a ceiling**. The real sale was likely lower.

| Model | Price | Sold | Condition / note | Link |
|---|---|---|---|---|
| Palomar StarLux 300 + LuxG, LuxY, LuxR handpieces | $6,120 listed price, ceiling (BO) | Sep 22, 2026 | Pre-owned | [eBay 287306193817](https://www.ebay.com/itm/287306193817) |
| Cutera Xeo | $5,340 listed price, ceiling (BO) | Oct 1, 2026 | Pre-owned; no shot count or working status stated | [eBay 287618838231](https://www.ebay.com/itm/287618838231) |
| Cutera Xeo | $3,500 | Nov 17, 2026 | **FOR PARTS** | [eBay 178465251557](https://www.ebay.com/itm/178465251557) |
| Candela GentleMax (title doesn't say Pro) | $4,500 listed price, ceiling (BO) | Sep 21, 2026 | Pre-owned; no shot count or working status stated | [eBay 267620973144](https://www.ebay.com/itm/267620973144) |
| Candela GentleLASE Plus console (1999, 755 nm, with wand) | $3,999 listed price, ceiling (BO) | Oct 9, 2026 | **FOR PARTS** | [eBay 960043531157](https://www.ebay.com/itm/960043531157) |
| Candela GentleLASE Plus console | $3,999 | Oct 7, 2026 | **FOR PARTS**; same seller, similar unit | [eBay 960031602529](https://www.ebay.com/itm/960031602529) |
| Cynosure Elite **Plus** (not Elite iQ) | $24,000 | Oct 6, 2026 | Pre-owned; Best Offer status unknown | [eBay 257199303781](https://www.ebay.com/itm/257199303781) |

**What didn't turn up:** We found no verified sale of a full GentleMax Pro, Elite iQ, PiQo4, DEKA Motus or Palomar Icon system in the window. Only parts sold, such as an Icon MaxG handpiece for $3,950 on Nov 6 ([eBay 820291890174](https://www.ebay.com/itm/820291890174)). Newer platforms mostly trade off eBay, so treat this as a thin sample.

**Tech-to-tech:** A $4–6k sale with no stated shot count or working status prices the unit as a gamble. Before buying, get the shot count, the lamp and head service history, and a fresh calibration log.

---

## 4. From RepairPlanet

RepairPlanet is in a quiet beta. Clinics can post a service request or list a used system for free. Techs can pick up jobs and use the manuals library. No pitch, no contract. [repairplanet.net](https://repairplanet.net)

Got a fault you want covered, or a sale price to share? Hit reply.

---

*You're getting this because you signed up for Laser Service Insider.*
[Unsubscribe]({{{RESEND_UNSUBSCRIBE_URL}}})
Medical Repair Network, PO Box 218, Somis, CA 93066
