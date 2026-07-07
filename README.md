# A.K. Payroll Payroll — Full Working Site

This version contains no demo accounts and no seeded demo employees.

## What works
- First-run secure administrator setup
- Login/logout with HTTP-only JWT cookie
- Password hashing with bcrypt
- Persistent SQLite database
- Employee create/edit/delete
- Salary structures and statutory identifiers
- Monthly attendance save/update
- Monthly payroll processing with immutable payroll snapshots
- Payslip view, print, and browser "Save as PDF"
- Payroll CSV reports
- Company profile and statutory registration fields
- Audit log
- Responsive desktop/mobile interface

## Start
1. Install Node.js 20+.
2. Copy `.env.example` to `.env`.
3. Replace `JWT_SECRET` with a long random secret.
4. Run:
   npm install
   npm start
5. Open http://localhost:3000
6. The first visitor must create the real administrator account.

## Production deployment
Use a Node.js host with persistent disk because the included database is SQLite at `data/payroll.db`.
Set:
- `NODE_ENV=production`
- `JWT_SECRET=<long random secret>`
- `PORT` if your host requires it

For multi-server/high-scale deployment, migrate SQLite to PostgreSQL before production use.

## Payroll/legal note
The software performs payroll from salary and deduction values configured for each employee. It does not claim to automatically determine every Indian PF/ESI/TDS/PT legal obligation. Those rules depend on eligibility, wage definitions, state, tax declarations, regime, thresholds, and changing law. Have your payroll professional validate configuration before live salary disbursement.

## Security note
Before handling real PAN, UAN, bank account, or salary data on the public internet, use HTTPS, backups, restricted server access, a managed secret store, database encryption strategy, access reviews, and a privacy/security review.


## Attendance upgrade
Daily attendance, 9 statuses, check-in/out, overtime, remarks, monthly summary, payable-day calculation, and payroll sync are included.

## Attendance-based salary calculation
Payroll now calculates salary from marked calendar attendance.
Paid days = Present + Work From Home + On Duty + 0.5 × Half Day + Weekly Off + Paid Leave + Holiday.
Absent and Unpaid Leave are unpaid. Monthly salary is prorated by the actual calendar days in the selected month using payable attendance days, and overtime is added separately. Recalculating a month replaces its prior payroll snapshot so attendance corrections are reflected.

## Hourly overtime payroll
Attendance includes overtime in hours for each calendar date. Each employee has an Overtime rate per hour (₹) in the employee salary profile.
Monthly overtime pay = total saved overtime hours × employee overtime hourly rate. It is added to attendance-based salary before deductions.
Payroll records retain overtime hours, hourly rate, and overtime pay for reporting and payslips.

## Employee photos
Employee Add/Edit now includes a photo picker. JPG, PNG and WebP files are accepted, resized and center-cropped in the browser, and saved with the employee record. Existing databases are upgraded automatically with a photo column.

## Attendance Excel export
Attendance now has a Download Excel button. The export is an Excel-compatible .xls workbook with two sheets: Daily Attendance and Monthly Summary. It includes status, check-in/out, overtime hours, remarks, payable days, and employee details.


## Percentage-based payroll deductions
Payroll processing calculates employee PF as 12% of earned Basic salary and employee ESI as 0.75% of earned gross salary. These deductions therefore reduce automatically when payable attendance days reduce gross earnings. Confirm statutory applicability and wage-base rules with a payroll professional before production use.
