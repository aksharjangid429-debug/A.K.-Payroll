
import express from "express";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import morgan from "morgan";
import { z } from "zod";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
dotenv.config();

const __dirname=path.dirname(fileURLToPath(import.meta.url));
const dataDir=process.env.AK_PAYROLL_DATA_DIR || path.join(__dirname,"data");
fs.mkdirSync(dataDir,{recursive:true});
const db=new Database(path.join(dataDir,"payroll.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.exec(`
CREATE TABLE IF NOT EXISTS users(
 id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,
 password_hash TEXT NOT NULL,role TEXT NOT NULL DEFAULT 'admin',created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS company(
 id INTEGER PRIMARY KEY CHECK(id=1),name TEXT NOT NULL,email TEXT,address TEXT,state TEXT,
 pan TEXT,tan TEXT,pf_code TEXT,esi_code TEXT,updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS employees(
 id INTEGER PRIMARY KEY AUTOINCREMENT,employee_code TEXT UNIQUE NOT NULL,name TEXT NOT NULL,email TEXT,
 phone TEXT,photo TEXT DEFAULT '',department TEXT,designation TEXT,joining_date TEXT,status TEXT DEFAULT 'Active',
 pan TEXT,uan TEXT,esi_no TEXT,bank_name TEXT,account_no TEXT,ifsc TEXT,
 basic REAL DEFAULT 0,hra REAL DEFAULT 0,allowance REAL DEFAULT 0,overtime_rate REAL DEFAULT 0,pf REAL DEFAULT 0,
 esi REAL DEFAULT 0,tds REAL DEFAULT 0,created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS attendance(
 id INTEGER PRIMARY KEY AUTOINCREMENT,employee_id INTEGER NOT NULL,month TEXT NOT NULL,
 working_days REAL DEFAULT 26,present_days REAL DEFAULT 26,paid_leave REAL DEFAULT 0,
 overtime_hours REAL DEFAULT 0,UNIQUE(employee_id,month),FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS daily_attendance(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 employee_id INTEGER NOT NULL,
 date TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'Present',
 check_in TEXT DEFAULT '',
 check_out TEXT DEFAULT '',
 overtime_hours REAL DEFAULT 0,
 remarks TEXT DEFAULT '',
 UNIQUE(employee_id,date),
 FOREIGN KEY(employee_id) REFERENCES employees(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS payroll_runs(
 id INTEGER PRIMARY KEY AUTOINCREMENT,month TEXT NOT NULL,status TEXT DEFAULT 'Processed',
 processed_at TEXT DEFAULT CURRENT_TIMESTAMP,processed_by INTEGER,FOREIGN KEY(processed_by) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS payroll_items(
 id INTEGER PRIMARY KEY AUTOINCREMENT,run_id INTEGER NOT NULL,employee_id INTEGER NOT NULL,
 paid_days REAL,overtime_hours REAL DEFAULT 0,overtime_rate REAL DEFAULT 0,overtime_pay REAL DEFAULT 0,gross REAL,pf REAL,esi REAL,tds REAL,other_deduction REAL DEFAULT 0,net REAL,
 FOREIGN KEY(run_id) REFERENCES payroll_runs(id) ON DELETE CASCADE,
 FOREIGN KEY(employee_id) REFERENCES employees(id)
);
CREATE TABLE IF NOT EXISTS audit_logs(
 id INTEGER PRIMARY KEY AUTOINCREMENT,user_id INTEGER,action TEXT NOT NULL,details TEXT,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
`);
try{db.prepare("SELECT overtime_rate FROM employees LIMIT 1").get()}catch{db.exec("ALTER TABLE employees ADD COLUMN overtime_rate REAL DEFAULT 0")}
try{db.prepare("SELECT photo FROM employees LIMIT 1").get()}catch{db.exec("ALTER TABLE employees ADD COLUMN photo TEXT DEFAULT ''")}
for(const col of ["overtime_hours REAL DEFAULT 0","overtime_rate REAL DEFAULT 0","overtime_pay REAL DEFAULT 0"]){
 const name=col.split(" ")[0];try{db.prepare(`SELECT ${name} FROM payroll_items LIMIT 1`).get()}catch{db.exec(`ALTER TABLE payroll_items ADD COLUMN ${col}`)}
}

// Ensure company-wide statutory percentage settings exist for older databases.
for (const sql of [
  "ALTER TABLE company ADD COLUMN pf_percentage REAL DEFAULT 12",
  "ALTER TABLE company ADD COLUMN esi_percentage REAL DEFAULT 0.75",
  "ALTER TABLE company ADD COLUMN shifts_json TEXT DEFAULT '[{\"name\":\"General Shift\",\"start\":\"09:00\",\"end\":\"18:00\"}]'",
  "ALTER TABLE company ADD COLUMN work_modes_json TEXT DEFAULT '[\"On-site\",\"Office\",\"Work from home\",\"Client site\",\"Field work\",\"Other\"]'",
  "ALTER TABLE daily_attendance ADD COLUMN shift TEXT DEFAULT ''",
  "ALTER TABLE daily_attendance ADD COLUMN work_mode TEXT DEFAULT ''"
]) { try { db.exec(sql); } catch (_) {} }


// Multi-company / account-isolation schema upgrade
db.exec(`
CREATE TABLE IF NOT EXISTS companies(
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 owner_user_id INTEGER NOT NULL,
 name TEXT NOT NULL,
 email TEXT DEFAULT '',
 state TEXT DEFAULT '',
 address TEXT DEFAULT '',
 pan TEXT DEFAULT '',
 tan TEXT DEFAULT '',
 pf_code TEXT DEFAULT '',
 esi_code TEXT DEFAULT '',
 default_pf_percentage REAL DEFAULT 12,
 default_esi_percentage REAL DEFAULT 0.75,
 created_at TEXT DEFAULT CURRENT_TIMESTAMP,
 FOREIGN KEY(owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);
`);
for (const sql of [
 "ALTER TABLE employees ADD COLUMN owner_user_id INTEGER",
 "ALTER TABLE employees ADD COLUMN company_id INTEGER",
 "ALTER TABLE attendance ADD COLUMN owner_user_id INTEGER",
 "ALTER TABLE attendance ADD COLUMN company_id INTEGER",
 "ALTER TABLE daily_attendance ADD COLUMN owner_user_id INTEGER",
 "ALTER TABLE daily_attendance ADD COLUMN company_id INTEGER",
 "ALTER TABLE payroll_runs ADD COLUMN owner_user_id INTEGER",
 "ALTER TABLE payroll_runs ADD COLUMN company_id INTEGER"
]) { try { db.exec(sql); } catch (_) {} }
try { db.exec("CREATE INDEX IF NOT EXISTS idx_employees_owner_company ON employees(owner_user_id,company_id)"); } catch(_){}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_daily_owner_company ON daily_attendance(owner_user_id,company_id)"); } catch(_){}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_runs_owner_company ON payroll_runs(owner_user_id,company_id)"); } catch(_){}

const activeCompanyId=req=>{
 const raw=Number(req.headers["x-company-id"]||0);
 if(!raw)return 0;
 const row=db.prepare("SELECT id FROM companies WHERE id=? AND owner_user_id=?").get(raw,req.user.id);
 return row?row.id:0;
};

try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_runs_scope_month ON payroll_runs(owner_user_id,company_id,month)"); } catch(_){}
const app=express();
app.use(helmet({contentSecurityPolicy:{directives:{defaultSrc:["'self'"],scriptSrc:["'self'"],styleSrc:["'self'","'unsafe-inline'"],imgSrc:["'self'","data:","blob:"],connectSrc:["'self'"]}}}));
app.use(express.json({limit:"1mb"}));
app.use((req,res,next)=>{if(req.path==="/"||req.path.endsWith(".html"))res.set("Cache-Control","no-store, max-age=0");next()});
app.use(cookieParser());
app.use(morgan("combined"));
const SECRET=process.env.JWT_SECRET || (process.env.NODE_ENV==="production" ? null : "LOCAL_DEV_ONLY_CHANGE_ME_123456789");
if(!SECRET) throw new Error("JWT_SECRET is required in production");
const sign=u=>jwt.sign({id:u.id,role:u.role,name:u.name},SECRET,{expiresIn:"8h"});
const auth=(req,res,next)=>{try{const t=req.cookies.token||req.headers.authorization?.replace("Bearer ","");if(!t)return res.status(401).json({error:"Authentication required"});req.user=jwt.verify(t,SECRET);next()}catch{return res.status(401).json({error:"Session expired"})}};
const audit=(uid,action,details="")=>db.prepare("INSERT INTO audit_logs(user_id,action,details) VALUES(?,?,?)").run(uid,action,details);


app.get("/api/companies",auth,(req,res)=>{
 res.json(db.prepare("SELECT * FROM companies WHERE owner_user_id=? ORDER BY id").all(req.user.id));
});
app.post("/api/companies",auth,(req,res)=>{try{
 const s=z.object({name:z.string().min(2),email:z.string().optional().default(""),state:z.string().optional().default(""),address:z.string().optional().default("")});
 const x=s.parse(req.body);
 const r=db.prepare("INSERT INTO companies(owner_user_id,name,email,state,address) VALUES(?,?,?,?,?)").run(req.user.id,x.name,x.email,x.state,x.address);
 audit(req.user.id,"ADD_COMPANY",x.name);res.json(db.prepare("SELECT * FROM companies WHERE id=?").get(r.lastInsertRowid));
}catch(e){res.status(400).json({error:e.message||"Could not add company"})}});
app.put("/api/companies/:id",auth,(req,res)=>{try{
 const c=db.prepare("SELECT * FROM companies WHERE id=? AND owner_user_id=?").get(req.params.id,req.user.id);
 if(!c)return res.status(404).json({error:"Company not found"});
 const x={...c,...req.body};
 db.prepare(`UPDATE companies SET name=?,email=?,state=?,address=?,pan=?,tan=?,pf_code=?,esi_code=?,default_pf_percentage=?,default_esi_percentage=? WHERE id=? AND owner_user_id=?`)
 .run(x.name,x.email||"",x.state||"",x.address||"",x.pan||"",x.tan||"",x.pf_code||"",x.esi_code||"",Number(x.default_pf_percentage??12),Number(x.default_esi_percentage??0.75),c.id,req.user.id);
 res.json({ok:true});
}catch(e){res.status(400).json({error:e.message||"Could not update company"})}});

app.post("/api/setup",async(req,res)=>{
 const count=db.prepare("SELECT COUNT(*) c FROM users").get().c;
 if(count)return res.status(409).json({error:"Setup already completed"});
 const s=z.object({name:z.string().min(2),email:z.string().email(),password:z.string().min(8),company:z.string().min(2)});
 const p=s.safeParse(req.body);if(!p.success)return res.status(400).json({error:"Enter valid details; password must be at least 8 characters"});
 const hash=await bcrypt.hash(p.data.password,12);
 const tx=db.transaction(()=>{const u=db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,'admin')").run(p.data.name,p.data.email.toLowerCase(),hash);db.prepare("INSERT OR REPLACE INTO company(id,name,email) VALUES(1,?,?)").run(p.data.company,p.data.email);return u.lastInsertRowid});
 const id=tx();const u=db.prepare("SELECT id,name,email,role FROM users WHERE id=?").get(id);
 res.cookie("token",sign(u),{httpOnly:true,sameSite:"strict",secure:process.env.NODE_ENV==="production",maxAge:8*3600*1000});res.json({user:u});
});
app.get("/api/setup-status",(req,res)=>res.json({needsSetup:db.prepare("SELECT COUNT(*) c FROM users").get().c===0}));
app.post("/api/signup",async(req,res)=>{
 const s=z.object({name:z.string().min(2).max(80),email:z.string().email(),password:z.string().min(8).max(128)});
 const p=s.safeParse(req.body);if(!p.success)return res.status(400).json({error:"Enter valid details; password must be at least 8 characters"});
 const email=p.data.email.toLowerCase();if(db.prepare("SELECT id FROM users WHERE email=?").get(email))return res.status(409).json({error:"An account with this email already exists"});
 const hash=await bcrypt.hash(p.data.password,12);
 const info=db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,'user')").run(p.data.name,email,hash);
 const u=db.prepare("SELECT id,name,email,role FROM users WHERE id=?").get(info.lastInsertRowid);
 res.cookie("token",sign(u),{httpOnly:true,sameSite:"strict",secure:process.env.NODE_ENV==="production",maxAge:8*3600*1000});audit(u.id,"SIGNUP");res.status(201).json({user:u});
});
app.post("/api/login",async(req,res)=>{const {email,password}=req.body||{};const u=db.prepare("SELECT * FROM users WHERE email=?").get(String(email||"").toLowerCase());if(!u||!await bcrypt.compare(String(password||""),u.password_hash))return res.status(401).json({error:"Invalid email or password"});res.cookie("token",sign(u),{httpOnly:true,sameSite:"strict",secure:process.env.NODE_ENV==="production",maxAge:8*3600*1000});audit(u.id,"LOGIN");res.json({user:{id:u.id,name:u.name,email:u.email,role:u.role}})});
app.post("/api/logout",(req,res)=>{res.clearCookie("token");res.json({ok:true})});
app.get("/api/me",auth,(req,res)=>res.json({user:req.user}));
app.get("/api/dashboard",auth,(req,res)=>{
 const selectedMonth=String(req.query.month||new Date().toISOString().slice(0,7)).slice(0,7);
 const totalEmployees=db.prepare("SELECT COUNT(*) c FROM employees WHERE status='Active'").get().c;
 const deptCount=db.prepare("SELECT COUNT(DISTINCT department) c FROM employees WHERE status='Active' AND COALESCE(department,'')<>''").get().c;
 const run=db.prepare("SELECT id FROM payroll_runs WHERE month=?").get(selectedMonth);
 const sums=run?db.prepare("SELECT COALESCE(SUM(gross),0) gross,COALESCE(SUM(net),0) net,COALESCE(SUM(pf),0) pf,COALESCE(SUM(esi),0) esi,COALESCE(SUM(tds),0) tds FROM payroll_items WHERE run_id=?").get(run.id):{gross:0,net:0,pf:0,esi:0,tds:0};
 const leaveAbsence=db.prepare("SELECT COUNT(*) c FROM daily_attendance WHERE substr(date,1,7)=? AND status IN ('Absent','Paid Leave','Unpaid Leave','Half Day')").get(selectedMonth).c;
 const departments=db.prepare("SELECT COALESCE(NULLIF(department,''),'Unassigned') name,COUNT(*) value FROM employees WHERE status='Active' GROUP BY COALESCE(NULLIF(department,''),'Unassigned') ORDER BY value DESC").all();
 const history=db.prepare("SELECT pr.month,ROUND(COALESCE(SUM(pi.gross),0),2) gross,ROUND(COALESCE(SUM(pi.net),0),2) net FROM payroll_runs pr LEFT JOIN payroll_items pi ON pi.run_id=pr.id GROUP BY pr.id ORDER BY pr.month DESC LIMIT 12").all().reverse();
 const attendance=db.prepare("SELECT status label,COUNT(*) value FROM daily_attendance WHERE substr(date,1,7)=? GROUP BY status ORDER BY value DESC").all(selectedMonth);
 const joiningTrend=db.prepare("SELECT substr(joining_date,1,7) label,COUNT(*) value FROM employees WHERE joining_date IS NOT NULL AND length(joining_date)>=7 GROUP BY substr(joining_date,1,7) ORDER BY label DESC LIMIT 12").all().reverse();
 const workforceStatus=db.prepare("SELECT COALESCE(NULLIF(status,''),'Unknown') label,COUNT(*) value FROM employees GROUP BY COALESCE(NULLIF(status,''),'Unknown')").all();
 const compliance=[{label:'PF',value:Math.round(sums.pf||0)},{label:'ESI',value:Math.round(sums.esi||0)},{label:'TDS',value:Math.round(sums.tds||0)}];
 const payrollRuns=[{label:'Processed',value:db.prepare("SELECT COUNT(*) c FROM payroll_runs").get().c},{label:'Pending',value:Math.max(0,1-(run?1:0))}];
 const salaryBands=db.prepare(`SELECT CASE WHEN (basic+hra+allowance)<15000 THEN '<15k' WHEN (basic+hra+allowance)<25000 THEN '15-25k' WHEN (basic+hra+allowance)<50000 THEN '25-50k' WHEN (basic+hra+allowance)<100000 THEN '50k-1L' ELSE '1L+' END label,COUNT(*) value FROM employees WHERE status='Active' GROUP BY label ORDER BY MIN(basic+hra+allowance)`).all();
 res.json({selectedMonth,kpis:{totalEmployees,monthlyPayroll:sums.gross||0,gross:sums.gross||0,net:sums.net||0,deductions:(sums.pf||0)+(sums.esi||0)+(sums.tds||0),departments:deptCount,leaveAbsence,tds:sums.tds||0},departments,history,salaryTrend:history.map(x=>({label:x.month,value:x.gross})),attendance,joiningTrend,workforceStatus,compliance,payrollRuns,salaryBands});
});
app.get("/api/employees",auth,(req,res)=>res.json(db.prepare("SELECT * FROM employees WHERE owner_user_id=? AND company_id=? ORDER BY id DESC").all(req.user.id,activeCompanyId(req))));
const empSchema=z.object({employee_code:z.string().min(1),name:z.string().min(2),email:z.string().optional().default(""),phone:z.string().optional().default(""),photo:z.string().max(1500000).optional().default(""),department:z.string().min(1),designation:z.string().min(1),joining_date:z.string().min(1),status:z.string().default("Active"),pan:z.string().optional().default(""),uan:z.string().optional().default(""),esi_no:z.string().optional().default(""),bank_name:z.string().optional().default(""),account_no:z.string().optional().default(""),ifsc:z.string().optional().default(""),basic:z.coerce.number().min(0),hra:z.coerce.number().min(0),allowance:z.coerce.number().min(0),overtime_rate:z.coerce.number().min(0).default(0),pf:z.coerce.number().min(0),esi:z.coerce.number().min(0),tds:z.coerce.number().min(0)});
app.post("/api/employees",auth,(req,res)=>{const p=empSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:"Invalid employee data"});try{const cid=activeCompanyId(req);if(!cid)return res.status(400).json({error:"Select a company first"});const d={...p.data,owner_user_id:req.user.id,company_id:cid};const keys=Object.keys(d);const r=db.prepare(`INSERT INTO employees(${keys.join(",")}) VALUES(${keys.map(()=>"?").join(",")})`).run(...keys.map(k=>d[k]));audit(req.user.id,"CREATE_EMPLOYEE",d.employee_code);res.json(db.prepare("SELECT * FROM employees WHERE id=? AND owner_user_id=? AND company_id=?").get(r.lastInsertRowid,req.user.id,cid))}catch(e){res.status(409).json({error:e.message||"Employee code already exists"})}});
app.put("/api/employees/:id",auth,(req,res)=>{const p=empSchema.safeParse(req.body);if(!p.success)return res.status(400).json({error:"Invalid employee data"});const d=p.data,keys=Object.keys(d);db.prepare(`UPDATE employees SET ${keys.map(k=>`${k}=?`).join(",")} WHERE id=? AND owner_user_id=? AND company_id=?`).run(...keys.map(k=>d[k]),req.params.id,req.user.id,activeCompanyId(req));audit(req.user.id,"UPDATE_EMPLOYEE",String(req.params.id));res.json(db.prepare("SELECT * FROM employees WHERE id=?").get(req.params.id))});
app.delete("/api/employees/:id",auth,(req,res)=>{db.prepare("DELETE FROM employees WHERE id=? AND owner_user_id=? AND company_id=?").run(req.params.id,req.user.id,activeCompanyId(req));audit(req.user.id,"DELETE_EMPLOYEE",String(req.params.id));res.json({ok:true})});

app.get("/api/daily-attendance/:month",auth,(req,res)=>{
 const employees=db.prepare("SELECT id,employee_code,name,department FROM employees WHERE status='Active' AND owner_user_id=? AND company_id=? ORDER BY name").all(req.user.id,activeCompanyId(req));
 const rows=db.prepare("SELECT * FROM daily_attendance WHERE substr(date,1,7)=? AND owner_user_id=? AND company_id=? ORDER BY date,employee_id").all(req.params.month,req.user.id,activeCompanyId(req));
 res.json({employees,rows});
});
app.put("/api/daily-attendance/:month",auth,(req,res)=>{
 const schema=z.array(z.object({
  employee_id:z.coerce.number(),date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  status:z.enum(["Present","Absent","Half Day","Paid Leave","Unpaid Leave","Weekly Off","Holiday","Work From Home","On Duty"]),
  shift:z.string().max(100).optional().default(""),work_mode:z.string().max(100).optional().default(""),
  overtime_hours:z.coerce.number().min(0).optional().default(0),remarks:z.string().max(250).optional().default("")
 }));
 const rows=schema.parse(req.body);
 if(rows.some(r=>!r.date.startsWith(req.params.month+"-"))) return res.status(400).json({error:"Attendance date does not match selected month"});
 const cid=activeCompanyId(req);
 if(!cid) return res.status(400).json({error:"Select a company first"});
 // Only allow attendance for employees belonging to the signed-in user and active company.
 const ownsEmployee=db.prepare("SELECT id FROM employees WHERE id=? AND owner_user_id=? AND company_id=?");
 if(rows.some(r=>!ownsEmployee.get(r.employee_id,req.user.id,cid)))
   return res.status(403).json({error:"One or more employees do not belong to the active company"});
 const st=db.prepare(`INSERT INTO daily_attendance(employee_id,date,status,shift,work_mode,overtime_hours,remarks,owner_user_id,company_id)
 VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(employee_id,date) DO UPDATE SET
 status=excluded.status,shift=excluded.shift,work_mode=excluded.work_mode,overtime_hours=excluded.overtime_hours,remarks=excluded.remarks,
 owner_user_id=excluded.owner_user_id,company_id=excluded.company_id`);
 db.transaction(()=>rows.forEach(r=>st.run(r.employee_id,r.date,r.status,r.shift,r.work_mode,r.overtime_hours,r.remarks,req.user.id,cid)))();
 audit(req.user.id,"SAVE_DAILY_ATTENDANCE",req.params.month);res.json({ok:true});
});

app.get("/api/attendance/:month/export-excel",auth,(req,res)=>{
 const month=req.params.month;
 if(!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({error:"Invalid month"});
 const cid=activeCompanyId(req);
 if(!cid) return res.status(400).json({error:"Select a company first"});
 const rows=db.prepare(`SELECT e.employee_code,e.name,e.department,d.date,d.status,d.shift,d.work_mode,
  d.overtime_hours,d.remarks
  FROM daily_attendance d JOIN employees e ON e.id=d.employee_id
  WHERE substr(d.date,1,7)=? AND d.owner_user_id=? AND d.company_id=?
    AND e.owner_user_id=? AND e.company_id=?
  ORDER BY e.name,d.date`).all(month,req.user.id,cid,req.user.id,cid);
 const summary=db.prepare(`SELECT e.employee_code,e.name,e.department,
  COALESCE(SUM(CASE WHEN d.status='Present' THEN 1 ELSE 0 END),0) present,
  COALESCE(SUM(CASE WHEN d.status='Absent' THEN 1 ELSE 0 END),0) absent,
  COALESCE(SUM(CASE WHEN d.status='Half Day' THEN 1 ELSE 0 END),0) half_day,
  COALESCE(SUM(CASE WHEN d.status='Paid Leave' THEN 1 ELSE 0 END),0) paid_leave,
  COALESCE(SUM(CASE WHEN d.status='Unpaid Leave' THEN 1 ELSE 0 END),0) unpaid_leave,
  COALESCE(SUM(CASE WHEN d.status='Weekly Off' THEN 1 ELSE 0 END),0) weekly_off,
  COALESCE(SUM(CASE WHEN d.status='Holiday' THEN 1 ELSE 0 END),0) holiday,
  COALESCE(SUM(CASE WHEN d.status='Work From Home' THEN 1 ELSE 0 END),0) wfh,
  COALESCE(SUM(CASE WHEN d.status='On Duty' THEN 1 ELSE 0 END),0) on_duty,
  COALESCE(SUM(d.overtime_hours),0) overtime_hours,
  COALESCE(SUM(CASE WHEN d.status IN ('Present','Paid Leave','Weekly Off','Holiday','Work From Home','On Duty') THEN 1 WHEN d.status='Half Day' THEN .5 ELSE 0 END),0) payable_days
  FROM employees e LEFT JOIN daily_attendance d ON d.employee_id=e.id AND substr(d.date,1,7)=?
    AND d.owner_user_id=? AND d.company_id=?
  WHERE e.status='Active' AND e.owner_user_id=? AND e.company_id=?
  GROUP BY e.id ORDER BY e.name`).all(month,req.user.id,cid,req.user.id,cid);
 const x=v=>String(v??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/\"/g,"&quot;");
 const cell=(v,type="String")=>`<Cell><Data ss:Type="${type}">${x(v)}</Data></Cell>`;
 const sheet=(name,headers,data)=>`<Worksheet ss:Name="${x(name)}"><Table><Row ss:StyleID="Header">${headers.map(h=>cell(h)).join("")}</Row>${data.map(r=>`<Row>${r.map(v=>cell(v,typeof v==="number"&&Number.isFinite(v)?"Number":"String")).join("")}</Row>`).join("")}</Table><WorksheetOptions xmlns="urn:schemas-microsoft-com:office:excel"><FreezePanes/><FrozenNoSplit/><SplitHorizontal>1</SplitHorizontal><TopRowBottomPane>1</TopRowBottomPane></WorksheetOptions></Worksheet>`;
 const detailHeaders=["Employee Code","Employee Name","Department","Date","Status","Shift","Work Mode","Overtime Hours","Remarks"];
 const detailData=rows.map(r=>[r.employee_code,r.name,r.department,r.date,r.status,r.shift||"",r.work_mode||"",Number(r.overtime_hours||0),r.remarks||""]);
 const sumHeaders=["Employee Code","Employee Name","Department","Present","Absent","Half Day","Paid Leave","Unpaid Leave","Weekly Off","Holiday","WFH","On Duty","OT Hours","Payable Days"];
 const sumData=summary.map(r=>[r.employee_code,r.name,r.department,Number(r.present),Number(r.absent),Number(r.half_day),Number(r.paid_leave),Number(r.unpaid_leave),Number(r.weekly_off),Number(r.holiday),Number(r.wfh),Number(r.on_duty),Number(r.overtime_hours),Number(r.payable_days)]);
 const xml=`<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet" xmlns:html="http://www.w3.org/TR/REC-html40"><Styles><Style ss:ID="Default" ss:Name="Normal"><Alignment ss:Vertical="Bottom"/><Borders/><Font/><Interior/><NumberFormat/><Protection/></Style><Style ss:ID="Header"><Font ss:Bold="1"/><Interior ss:Color="#D9EAF7" ss:Pattern="Solid"/></Style></Styles>${sheet("Daily Attendance",detailHeaders,detailData)}${sheet("Monthly Summary",sumHeaders,sumData)}</Workbook>`;
 audit(req.user.id,"EXPORT_ATTENDANCE_EXCEL",month);
 res.status(200);
 res.setHeader("Content-Type","application/vnd.ms-excel; charset=utf-8");
 res.setHeader("Content-Disposition",`attachment; filename="Attendance-${month}.xls"`);
 res.setHeader("Cache-Control","no-store");
 res.send(Buffer.from(xml,"utf8"));
});

app.get("/api/attendance-summary/:month",auth,(req,res)=>{
 const employees=db.prepare("SELECT id,employee_code,name,department FROM employees WHERE status='Active' AND owner_user_id=? AND company_id=? ORDER BY name").all(req.user.id,activeCompanyId(req));
 const rows=employees.map(e=>{
  const a=db.prepare(`SELECT
   COALESCE(SUM(CASE WHEN status='Present' THEN 1 ELSE 0 END),0) present,
   COALESCE(SUM(CASE WHEN status='Absent' THEN 1 ELSE 0 END),0) absent,
   COALESCE(SUM(CASE WHEN status='Half Day' THEN 1 ELSE 0 END),0) half_day,
   COALESCE(SUM(CASE WHEN status='Paid Leave' THEN 1 ELSE 0 END),0) paid_leave,
   COALESCE(SUM(CASE WHEN status='Unpaid Leave' THEN 1 ELSE 0 END),0) unpaid_leave,
   COALESCE(SUM(CASE WHEN status='Weekly Off' THEN 1 ELSE 0 END),0) weekly_off,
   COALESCE(SUM(CASE WHEN status='Holiday' THEN 1 ELSE 0 END),0) holiday,
   COALESCE(SUM(CASE WHEN status='Work From Home' THEN 1 ELSE 0 END),0) wfh,
   COALESCE(SUM(CASE WHEN status='On Duty' THEN 1 ELSE 0 END),0) on_duty,
   COALESCE(SUM(overtime_hours),0) overtime_hours,COUNT(*) marked_days
   FROM daily_attendance WHERE employee_id=? AND substr(date,1,7)=?`).get(e.id,req.params.month);
  const payable=a.present+a.paid_leave+a.weekly_off+a.holiday+a.wfh+a.on_duty+a.half_day*.5;
  return {...e,...a,payable_days:payable};
 });
 res.json(rows);
});
app.post("/api/attendance-summary/:month/sync-payroll",auth,(req,res)=>{
 const employees=db.prepare("SELECT id FROM employees WHERE status='Active'").all();
 const up=db.prepare(`INSERT INTO attendance(employee_id,month,working_days,present_days,paid_leave,overtime_hours)
 VALUES(?,?,?,?,?,?) ON CONFLICT(employee_id,month) DO UPDATE SET
 working_days=excluded.working_days,present_days=excluded.present_days,paid_leave=excluded.paid_leave,overtime_hours=excluded.overtime_hours`);
 let synced=0;
 db.transaction(()=>employees.forEach(e=>{
  const a=db.prepare(`SELECT
   COALESCE(SUM(CASE WHEN status IN ('Present','Work From Home','On Duty') THEN 1 WHEN status='Half Day' THEN .5 ELSE 0 END),0) present,
   COALESCE(SUM(CASE WHEN status IN ('Paid Leave','Weekly Off','Holiday') THEN 1 ELSE 0 END),0) paid,
   COALESCE(SUM(overtime_hours),0) ot,COUNT(*) marked
   FROM daily_attendance WHERE employee_id=? AND substr(date,1,7)=?`).get(e.id,req.params.month);
  if(a.marked){up.run(e.id,req.params.month,a.marked,a.present,a.paid,a.ot);synced++}
 }))();
 audit(req.user.id,"SYNC_ATTENDANCE_TO_PAYROLL",req.params.month);res.json({ok:true,synced});
});

app.get("/api/attendance/:month",auth,(req,res)=>{const emps=db.prepare("SELECT id,employee_code,name FROM employees WHERE status='Active' ORDER BY name").all();const rows=emps.map(e=>db.prepare("SELECT * FROM attendance WHERE employee_id=? AND month=?").get(e.id,req.params.month)||{employee_id:e.id,month:req.params.month,working_days:26,present_days:26,paid_leave:0,overtime_hours:0,...e});res.json(rows.map(r=>({...r,...emps.find(e=>e.id===r.employee_id)})))});
app.put("/api/attendance/:month",auth,(req,res)=>{const rows=z.array(z.object({employee_id:z.coerce.number(),working_days:z.coerce.number().min(1),present_days:z.coerce.number().min(0),paid_leave:z.coerce.number().min(0),overtime_hours:z.coerce.number().min(0)})).parse(req.body);const st=db.prepare(`INSERT INTO attendance(employee_id,month,working_days,present_days,paid_leave,overtime_hours) VALUES(?,?,?,?,?,?) ON CONFLICT(employee_id,month) DO UPDATE SET working_days=excluded.working_days,present_days=excluded.present_days,paid_leave=excluded.paid_leave,overtime_hours=excluded.overtime_hours`);db.transaction(()=>rows.forEach(r=>st.run(r.employee_id,req.params.month,r.working_days,r.present_days,r.paid_leave,r.overtime_hours)))();audit(req.user.id,"SAVE_ATTENDANCE",req.params.month);res.json({ok:true})});
app.post("/api/payroll/:month/process",auth,(req,res)=>{try{
 const month=req.params.month;
 // Recalculate the selected month so attendance changes are reflected.
 const existingRun=db.prepare("SELECT id FROM payroll_runs WHERE month=? AND owner_user_id=? AND company_id=?").get(month,req.user.id,activeCompanyId(req));
 if(existingRun){ db.prepare("DELETE FROM payroll_runs WHERE id=?").run(existingRun.id); }
 const emps=db.prepare("SELECT * FROM employees WHERE status='Active' AND owner_user_id=? AND company_id=?").all(req.user.id,activeCompanyId(req));
 const tx=db.transaction(()=>{
  const run=db.prepare("INSERT INTO payroll_runs(month,processed_by,owner_user_id,company_id) VALUES(?,?,?,?)").run(month,req.user.id,req.user.id,activeCompanyId(req));
  const ins=db.prepare("INSERT INTO payroll_items(run_id,employee_id,paid_days,overtime_hours,overtime_rate,overtime_pay,gross,pf,esi,tds,net) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  for(const e of emps){
   const a=db.prepare(`SELECT
    COUNT(*) marked_days,
    COALESCE(SUM(CASE WHEN status IN ('Present','Work From Home','On Duty') THEN 1 WHEN status='Half Day' THEN .5 ELSE 0 END),0) present_units,
    COALESCE(SUM(CASE WHEN status='Weekly Off' THEN 1 ELSE 0 END),0) week_off_days,
    COALESCE(SUM(CASE WHEN status IN ('Paid Leave','Holiday') THEN 1 ELSE 0 END),0) other_paid_days,
    COALESCE(SUM(overtime_hours),0) overtime_hours
    FROM daily_attendance WHERE employee_id=? AND substr(date,1,7)=?`).get(e.id,month);
   if(!a.marked_days) throw new Error(`Attendance not marked for ${e.name}`);
   const paidDays=a.present_units+a.week_off_days+a.other_paid_days;
   // Prorate monthly salary by actual calendar days in the selected month.
   // Paid days include Present/WFH/On Duty, 0.5 Half Day, Weekly Off, Paid Leave and Holiday.
   const [year,monthNo]=month.split("-").map(Number);
   const salaryDays=new Date(year,monthNo,0).getDate();
   const basic=Number(e.basic||0),hra=Number(e.hra||0),allowance=Number(e.allowance||0);
   const monthlySalary=basic+hra+allowance;
   const attendanceSalary=salaryDays>0?(monthlySalary/salaryDays)*paidDays:0;
   const overtimeHours=Number(a.overtime_hours||0);
   const overtimeRate=Number(e.overtime_rate||0);
   const overtimePay=overtimeRate*overtimeHours;
   const gross=attendanceSalary+overtimePay;
   // Employee-specific percentage deductions from earned gross salary.
   // Each employee can have a different PF and ESI rate.
   const pfRate=Math.max(0,Number(e.pf ?? 0));
   const esiRate=Math.max(0,Number(e.esi ?? 0));
   // PF is deducted only on earned Basic salary for paid days.
   // HRA, allowances and overtime are excluded from the PF base.
   const earnedBasic=salaryDays>0?(basic/salaryDays)*paidDays:0;
   const pf=Math.round(earnedBasic*(pfRate/100)*100)/100;
   // ESI remains calculated on earned gross salary.
   const esi=Math.round(gross*(esiRate/100)*100)/100;
   const tds=Number(e.tds||0);
   const net=Math.max(0,gross-pf-esi-tds);
   ins.run(run.lastInsertRowid,e.id,paidDays,overtimeHours,overtimeRate,overtimePay,gross,pf,esi,tds,net);
  }
  return run.lastInsertRowid;
 });
 const id=tx();audit(req.user.id,"PROCESS_PAYROLL",month);res.json({ok:true,id});
 }catch(e){res.status(500).json({error:e.message||"Could not process payroll"})}});

app.get("/api/payroll-runs",auth,(req,res)=>res.json(db.prepare("SELECT pr.*,COUNT(pi.id) employees,ROUND(COALESCE(SUM(pi.gross),0),2) gross,ROUND(COALESCE(SUM(pi.net),0),2) net FROM payroll_runs pr LEFT JOIN payroll_items pi ON pi.run_id=pr.id GROUP BY pr.id ORDER BY pr.id DESC").all()));
app.get("/api/payroll/:month",auth,(req,res)=>res.json(db.prepare("SELECT pi.*,e.employee_code,e.name,e.department,e.designation,e.basic,e.hra FROM payroll_items pi JOIN payroll_runs pr ON pr.id=pi.run_id JOIN employees e ON e.id=pi.employee_id WHERE pr.month=? ORDER BY e.name").all(req.params.month)));
app.get("/api/payslip/:month/:employeeId",auth,(req,res)=>{const cid=activeCompanyId(req);const r=db.prepare("SELECT e.id employee_id,e.employee_code,e.name,e.department,e.designation,e.pan,e.uan,e.basic,e.hra,pr.month,co.name company_name,co.address company_address,pi.paid_days,pi.gross,pi.pf,pi.esi,pi.tds,pi.net FROM payroll_items pi JOIN payroll_runs pr ON pr.id=pi.run_id JOIN employees e ON e.id=pi.employee_id LEFT JOIN companies co ON co.id=pr.company_id WHERE pr.month=? AND e.id=? AND pr.owner_user_id=? AND pr.company_id=? AND e.owner_user_id=? AND e.company_id=?").get(req.params.month,req.params.employeeId,req.user.id,cid,req.user.id,cid);if(!r)return res.status(404).json({error:"Payslip not found"});res.json(r)});
app.get("/api/company",auth,(req,res)=>res.json(db.prepare("SELECT * FROM company WHERE id=1").get()||{}));
app.put("/api/company",auth,(req,res)=>{const d=req.body;let shifts=[],modes=[];try{shifts=JSON.parse(d.shifts_json||"[]")}catch{}try{modes=JSON.parse(d.work_modes_json||"[]")}catch{}if(!Array.isArray(shifts)||!shifts.length)return res.status(400).json({error:"Add at least one valid shift"});if(!Array.isArray(modes)||!modes.length)return res.status(400).json({error:"Add at least one work mode"});db.prepare("INSERT INTO company(id,name,email,address,state,pan,tan,pf_code,esi_code,pf_percentage,esi_percentage,shifts_json,work_modes_json) VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,email=excluded.email,address=excluded.address,state=excluded.state,pan=excluded.pan,tan=excluded.tan,pf_code=excluded.pf_code,esi_code=excluded.esi_code,pf_percentage=excluded.pf_percentage,esi_percentage=excluded.esi_percentage,shifts_json=excluded.shifts_json,work_modes_json=excluded.work_modes_json,updated_at=CURRENT_TIMESTAMP").run(d.name||"A.K. Payroll",d.email||"",d.address||"",d.state||"",d.pan||"",d.tan||"",d.pf_code||"",d.esi_code||"",Math.max(0,Number(d.pf_percentage ?? 12)),Math.max(0,Number(d.esi_percentage ?? 0.75)),JSON.stringify(shifts),JSON.stringify(modes));audit(req.user.id,"UPDATE_COMPANY");res.json({ok:true})});
app.get("/api/audit",auth,(req,res)=>res.json(db.prepare("SELECT a.*,u.name user_name FROM audit_logs a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.id DESC LIMIT 100").all()));
app.use(express.static(path.join(__dirname,"public")));
app.get("*",(req,res)=>res.sendFile(path.join(__dirname,"public","index.html")));
app.use((err,req,res,next)=>res.status(400).json({error:err?.issues?.[0]?.message||"Invalid request"}));

// A.K. Payroll GitHub Releases update endpoint
app.post('/api/app/check-updates', async (req, res) => {
  try {
    const currentVersion = "2.0.0";
    const response = await fetch('https://api.github.com/repos/aksharjangid429-debug/A.K.-Payroll/releases/latest', {
      headers: {'Accept':'application/vnd.github+json','User-Agent':'AK-Payroll-Update-Checker'}
    });
    if (!response.ok) throw new Error('GitHub release check returned HTTP ' + response.status);
    const release = await response.json();
    const latestVersion = String(release.tag_name || '').replace(/^v/i,'');
    const parts=v=>String(v).split('.').map(n=>parseInt(n,10)||0);
    const newer=(a,b)=>{const x=parts(a),y=parts(b);for(let i=0;i<Math.max(x.length,y.length);i++){if((x[i]||0)!==(y[i]||0))return(x[i]||0)>(y[i]||0)}return false};
    const exe=Array.isArray(release.assets)?release.assets.find(a=>/\.exe$/i.test(a.name||'')):null;
    res.json({currentVersion,latestVersion,updateAvailable:newer(latestVersion,currentVersion),downloadUrl:exe?exe.browser_download_url:release.html_url});
  } catch(error) { res.status(500).json({error:error.message||'Unable to check for updates'}); }
});

app.listen(process.env.PORT||3000,()=>console.log(`A.K. Payroll Payroll running on port ${process.env.PORT||3000}`));
