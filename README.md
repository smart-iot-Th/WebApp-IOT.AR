# ⚡ Smart Power IoT (PZEM-004T) — Mobile PWA & 3-Way Ecosystem

เว็บแอปพลิเคชันติดตามพลังงานไฟฟ้า **PZEM-004T** และควบคุมสวิตช์โหลด **4 ช่อง (Relay 1–4)** แบบ **Progressive Web App (PWA)** รองรับโหมดเต็มจอ Standalone บน iOS/Android, แจ้งเตือนหน้าจอล็อคด้วย **Web Push (VAPID)**, ซิงค์ระหว่างอุปกรณ์ระดับ **Real-Time SSE (< 50 ms)** และทำงานร่วมกัน 3 ประสานตลอด 24 ชม.

---

## 🌐 ลิงก์ใช้งานจริง (Production URLs)

* 📱 **หน้าหลัก Web App (PWA 24 ชม.):**
  👉 **`https://smart-iot-th.github.io/WebApp-IOT.AR/`**
* 🛠️ **ศูนย์จัดการหลังบ้าน (Admin Control Center):**
  👉 **`https://smart-iot-th.github.io/WebApp-IOT.AR/admin.html`** *(รหัสเริ่มต้น: `admin1234`)*
* 🔌 **ESP32 GitHub Cloud Hub:**
  👉 **`https://smart-iot-th.github.io/Server-ESP32/`**
* 💾 **ESP32-S3 IoT Data Server (LAN 24 ชม.):**
  👉 **`http://192.168.1.200/`**

---

## 🔗 สถาปัตยกรรม 3 ระบบทำงานร่วมกัน

1. **ESP32 Relay + PZEM-004T (`esp32/esp32_github_client`):**
   - วัดค่าไฟฟ้าจริง 6 พารามิเตอร์: `Voltage (V)`, `Current (A)`, `Power (W)`, `Energy (kWh)`, `Frequency (Hz)`, `Power Factor (PF)` บนขา `RX=18, TX=19`
   - ดึงคำสั่ง `Relay 1–4` จาก GitHub Cloud ทุก 2 วินาที และส่ง Telemetry ทุก 45 วินาที
2. **ESP32-S3 Data Server (`192.168.1.200`):**
   - ดึงข้อมูลจาก GitHub Cloud บันทึกลงหน่วยความจำ LittleFS ตลอด 24 ชม. และส่งประวัติกราฟเข้า Web App อัตโนมัติ
3. **Smart Power IoT Web App (`webapp-power` / `WebApp-IOT.AR`):**
   - **เมื่อเปิด Server บนคอม (`npm start`):** ซิงค์ผ่าน **SSE Real-Time** + **ETag GitHub Poller (2.5s)** + **Cloudflare HTTPS Tunnel Auto-Discovery**
   - **เมื่อปิดคอมพิวเตอร์:** ทำงานผ่าน **GitHub Pages + Direct GitHub API 24 ชม.** (ตั้งค่า Token ครั้งเดียวในเมนู *ตั้งค่า > โปรไฟล์ & คลาวด์*)

---

## 📂 โครงสร้างไฟล์หลักสำหรับพัฒนาต่อ

| ไฟล์ / โฟลเดอร์ | หน้าที่ |
|---|---|
| `index.html` | โครงสร้างหน้าหลัก 5 แท็บ (หน้าแรก, ควบคุม, กราฟ, แจ้งเตือน, ตั้งค่า) |
| `admin.html` / `js/admin.js` | ศูนย์จัดการหลังบ้าน, ทดสอบยิงแจ้งเตือน, PZEM Simulator, ตั้งเกณฑ์เบรกเกอร์ |
| `css/style.css`, `css/components.css`, `css/power-ui.css` | ระบบธีม Dark/Light และดีไซน์ UI ทั้งหมด |
| `js/app.js` | Logic หน้าบ้าน, กราฟ Spline 4 ชุด, SSE Stream, 2-Way Relay Control, เปลี่ยนชื่อรีเลย์, ตารางเวลา |
| `js/notification.js` / `sdk/notify-model.js` / `sw.js` | ระบบแจ้งเตือน Web Push หน้าจอล็อค, เสียงเตือน, และจัดการรายการอ่าน/ลบถาวร |
| `server.js` / `src/NotifyEngine.js` / `src/storage.js` | เซิร์ฟเวอร์ Node.js, กฎแจ้งเตือนไฟฟ้าอัตโนมัติ, In-Memory Cache, GitHub & S3 Sync |
