const express = require('express');
const router = express.Router();
const db = require('../config/database');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Tesseract = require('tesseract.js');
const Jimp = require('jimp');

// Middleware ตรวจสอบการเข้าสู่ระบบ
function requireLogin(req, res, next) {
  if (!req.session.userId) {
    return res.status(401).json({ success: false, message: 'กรุณาเข้าสู่ระบบก่อนดำเนินการ' });
  }
  next();
}

// ฟังก์ชันสำหรับดาวน์โหลดรูปภาพจาก LINE API
function downloadLineImage(token, messageId, savePath) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api-data.line.me',
      port: 443,
      path: `/v2/bot/message/${messageId}/content`,
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${token}`
      }
    };

    const fileStream = fs.createWriteStream(savePath);

    const req = https.request(options, (res) => {
      if (res.statusCode !== 200) {
        return reject(new Error(`LINE Content API returned status ${res.statusCode}`));
      }
      res.pipe(fileStream);
      fileStream.on('finish', () => {
        fileStream.close();
        resolve(savePath);
      });
    });

    req.on('error', (err) => {
      fs.unlink(savePath, () => {}); // ลบไฟล์ที่โหลดไม่เสร็จ
      reject(err);
    });
    req.end();
  });
}

// ฟังก์ชันแกะข้อมูลยอดเงินจากภาพสลิปฝั่ง Server โดยใช้การจัดคะแนน (Scoring Algorithm) และ Jimp Preprocessing
async function processSlipOCR(imagePath) {
  const tempPath = path.join(path.dirname(imagePath), `prep_${path.basename(imagePath)}`);
  try {
    // 1. ปรับปรุงรูปภาพด้วย Jimp: แปลงเป็นโทนสีขาวดำคอนทราสต์สูง เพื่อให้อ่านตัวหนังสือสีสว่าง (เช่น ยอดเงินสีเขียวใน KBank) ได้ชัดเจน
    const img = await Jimp.read(imagePath);
    await img
      .greyscale()
      .contrast(0.9)
      .threshold({ max: 150 })
      .writeAsync(tempPath);

    // 2. ส่งภาพที่ปรับปรุงแล้วให้ Tesseract OCR สแกน
    const { data: { text } } = await Tesseract.recognize(tempPath, 'tha+eng');
    const normalizedText = text.replace(/\u0E4D\u0E32/g, '\u0E33').replace(/,/g, '');
    const lines = normalizedText.split('\n').map(line => line.trim()).filter(line => line.length > 0);

    let possibleAmounts = [];

    // 1. ดึงตัวเลขที่มีทศนิยม 2 ตำแหน่ง (เช่น 2640.00)
    const decimalRegex = /(\d+\.\d{2})/g;
    // 2. ดึงตัวเลขจำนวนเต็มที่ตามด้วยหน่วยเงิน (รวมถึงคำที่ OCR มักอ่านผิด เช่น un, บาก, บาน)
    const integerWithUnitRegex = /\b(\d+)\s*(?:บาท|thb|usd|฿|un|บาก|บาน)\b/gi;
    // 3. ดึงตัวเลขจำนวนเต็มใดๆ ในบรรทัดที่มีคีย์เวิร์ดยอดเงิน
    const anyIntegerRegex = /\b(\d+)\b/g;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let match;

      // ตรวจสอบทศนิยมก่อน (ให้คะแนนพื้นฐานสูง)
      decimalRegex.lastIndex = 0;
      while ((match = decimalRegex.exec(line)) !== null) {
        const val = parseFloat(match[1]);
        if (isNaN(val)) continue;
        addPossibleAmount(val, 15, line, i);
      }

      // ตรวจสอบจำนวนเต็มที่มีหน่วยเงินตามหลัง (เช่น 28 un, 70 บาท)
      integerWithUnitRegex.lastIndex = 0;
      while ((match = integerWithUnitRegex.exec(line)) !== null) {
        const val = parseFloat(match[1]);
        if (isNaN(val)) continue;
        // ป้องกันการเก็บตัวเลขซ้ำกับทศนิยม
        if (possibleAmounts.some(p => p.line === line && Math.abs(p.val - val) < 1)) continue;
        addPossibleAmount(val, 12, line, i);
      }

      // ตรวจสอบจำนวนเต็มทั่วไปในบรรทัดที่มีคีย์เวิร์ดยอดเงิน
      if (/(?:จำนวนเงิน|จํานวนเงิน|ยอดเงิน|ยอดโอน|โอนเงิน|ยอดชำระ|ค่าชาร์จ|amount|net|total|ชำระ|ชําระ|นวนเงิน|ค่าสินค้า)/i.test(line)) {
        anyIntegerRegex.lastIndex = 0;
        while ((match = anyIntegerRegex.exec(line)) !== null) {
          const val = parseFloat(match[1]);
          if (isNaN(val)) continue;
          if (possibleAmounts.some(p => p.line === line && Math.abs(p.val - val) < 1)) continue;
          
          // ข้ามปี พ.ศ. ค.ศ. หรือตัวเลขอ้างอิงที่ยาวเกินไป
          if (val === 2569 || val === 2026 || val > 100000) continue; 
          
          addPossibleAmount(val, 8, line, i);
        }
      }
    }

    function addPossibleAmount(val, baseScore, line, index) {
      let score = baseScore;

      // คีย์เวิร์ดบวกคะแนน
      if (/(?:จำนวนเงิน|จํานวนเงิน|ยอดเงิน|ยอดโอน|โอนเงิน|ยอดชำระ|ค่าชาร์จ|amount|net|total|ชำระ|ชําระ|นวนเงิน|ค่าสินค้า)/i.test(line)) {
        score += 10;
      }
      
      if (index > 0) {
        const prevLine = lines[index - 1];
        if (/(?:จำนวนเงิน|จํานวนเงิน|ยอดเงิน|ยอดโอน|โอนเงิน|ยอดชำระ|ค่าชาร์จ|amount|net|total|โอน|จ่าย|านวนเงิน|นวนเงิน|เงิน|ชำระ|ชําระ)/i.test(prevLine)) {
          score += 8;
        }
      }

      // คีย์เวิร์ดหักคะแนน
      if (/(?:ค่าธรรมเนียม|fee|ธรรมเนียม)/i.test(line)) {
        score -= 25;
      }
      if (index > 0 && /(?:ค่าธรรมเนียม|fee|ธรรมเนียม)/i.test(lines[index - 1])) {
        score -= 25;
      }

      // วันที่และเวลา
      if (line.includes(':') || line.includes('/') || /\b(202\d|256\d)\b/.test(line)) {
        score -= 15;
      }

      // ค่าติดลบหรือ 0
      if (val <= 0) {
        score -= 100;
      }
      
      // ตัวเลขที่มีค่าสมเหตุสมผล
      if (val > 1) {
        score += 1;
      }

      possibleAmounts.push({ val, score, line });
    }

    if (possibleAmounts.length === 0) {
      return null;
    }

    // เรียงคะแนนจากมากไปน้อย
    possibleAmounts.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return b.val - a.val;
    });

    console.log('LINE OCR parsed amounts with scores:', possibleAmounts);
    return possibleAmounts[0].val;
  } catch (err) {
    console.error('OCR Error:', err);
    return null;
  } finally {
    // ลบไฟล์ภาพชั่วคราวทิ้ง เพื่อไม่ให้เปลืองพื้นที่ของระบบ
    if (fs.existsSync(tempPath)) {
      fs.unlink(tempPath, () => {});
    }
  }
}

// ฟังก์ชันสำหรับแกะรายละเอียดการชาร์จรถ EV จากข้อความแชท
function parseEVDetails(text, amount) {
  let start_battery = null;
  let end_battery = null;
  let odometer = null;
  let energy_delivered = null;
  let charger_power = null;
  let station_name = null;

  // 1. หาค่าแบตเตอรี่ เช่น แบต 20-80 หรือ 20-80 หรือ 20to80
  const batteryMatch = text.match(/(?:แบต|battery)?\s*(\d{1,3})\s*(?:[-–]|to|ถึง)\s*(\d{1,3})/i);
  if (batteryMatch) {
    const start = parseInt(batteryMatch[1]);
    const end = parseInt(batteryMatch[2]);
    if (start >= 0 && start <= 100 && end >= 0 && end <= 100) {
      start_battery = start;
      end_battery = end;
    }
  }

  // 2. หาเลขไมล์ เช่น ไมล์ 12450 หรือ เลขไมล์ 12450 หรือ odo 12450
  const odometerMatch = text.match(/(?:เลขไมล์|ไมล์|odo(?:meter)?|วิ่ง)\s*(\d+)/i);
  if (odometerMatch) {
    odometer = parseInt(odometerMatch[1]);
  }

  // 3. หาหน่วยพลังงานที่ได้รับ เช่น 45 หน่วย หรือ 45 kwh หรือ พลังงาน 45
  const energyMatch = text.match(/(?:พลังงาน|หน่วยไฟ)?\s*(\d+(?:\.\d+)?)\s*(?:หน่วย|kwh)/i) ||
                      text.match(/(?:พลังงาน|หน่วยไฟ)\s*(\d+(?:\.\d+)?)/i);
  if (energyMatch) {
    energy_delivered = parseFloat(energyMatch[1]);
  }

  // 4. หากำลังตู้ชาร์จ เช่น 120kw หรือ 120 kw
  const powerMatch = text.match(/\b(\d+)\s*(?:kw|กิโลวัตต์)\b/i);
  if (powerMatch) {
    charger_power = parseInt(powerMatch[1]);
  }

  // 5. หาสถานีชาร์จ (คำอื่นๆ ที่ไม่ใช่ตัวเลขบอกจำนวนเงิน แบตเตอรี่ ไมล์ หรือกำลังไฟ)
  let cleanText = text;
  if (amount) cleanText = cleanText.replace(amount.toString(), '');
  if (batteryMatch) cleanText = cleanText.replace(batteryMatch[0], '');
  if (odometerMatch) cleanText = cleanText.replace(odometerMatch[0], '');
  if (energyMatch) cleanText = cleanText.replace(energyMatch[0], '');
  if (powerMatch) cleanText = cleanText.replace(powerMatch[0], '');
  
  // ลบคำคีย์เวิร์ดเกี่ยวกับชาร์จไฟออก
  cleanText = cleanText.replace(/(?:ชาร์จไฟรถ|ชาร์จไฟ|ชาร์จ|ตู้ชาร์จ|ev)/gi, '');
  
  const words = cleanText.trim().split(/\s+/).filter(w => w.length > 0 && isNaN(w));
  if (words.length > 0) {
    station_name = words[0].substring(0, 50);
  }

  return {
    station_name,
    charger_power,
    energy_delivered,
    start_battery,
    end_battery,
    odometer
  };
}




// ฟังก์ชันสร้างรายงานสรุปรายจ่ายสะสมประจำเดือน
async function generateMonthlySummaryReport(userId = null) {
  const today = new Date();
  const year = today.getFullYear();
  const month = today.getMonth() + 1; // 1-indexed

  // 1. ดึงยอดคงเหลือทั้งหมด (All-time overall balance)
  let overallQuery = `
    SELECT 
      SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END) as totalIncome,
      SUM(CASE WHEN type = 'expense' AND payment_method != 'credit' THEN amount ELSE 0 END) as totalExpense
    FROM transactions
  `;
  const overallParams = [];
  if (userId) {
    overallQuery += ` WHERE user_id = ? `;
    overallParams.push(userId);
  }
  const [overallRows] = await db.query(overallQuery, overallParams);
  const overallBalance = (parseFloat(overallRows[0].totalIncome) || 0) - (parseFloat(overallRows[0].totalExpense) || 0);

  // 2. ดึงข้อมูลรายรับ/รายจ่าย แยกประเภทของเดือนนี้
  let monthlyQuery = `
    SELECT t.amount, t.type, c.name as category_name, u.display_name
    FROM transactions t
    JOIN categories c ON t.category_id = c.id
    JOIN users u ON t.user_id = u.id
    WHERE MONTH(t.transaction_date) = ? AND YEAR(t.transaction_date) = ?
  `;
  const monthlyParams = [month, year];
  if (userId) {
    monthlyQuery += ` AND t.user_id = ? `;
    monthlyParams.push(userId);
  }
  const [rows] = await db.query(monthlyQuery, monthlyParams);

  const monthStr = today.toLocaleDateString('th-TH', { month: 'long', year: 'numeric' });

  if (rows.length === 0) {
    let msg = `📊 สรุปการเงินประจำเดือน\n📅 ประจำเดือน: ${monthStr}\n\n`;
    msg += `🌸 เดือนนี้ยังไม่มีรายการเงินบันทึกเข้ามาเลยจ้า!\n\n`;
    msg += `🏡 ภาพรวมสะสมของบ้านเรา:\n`;
    msg += `  - เงินคงเหลือทั้งหมด: ${overallBalance.toLocaleString('th-TH')} บาท 🐷`;
    return msg;
  }

  let totalIncome = 0;
  let totalExpense = 0;
  const categories = {};
  const users = {};

  rows.forEach(r => {
    const amt = parseFloat(r.amount);
    if (r.type === 'income') {
      totalIncome += amt;
    } else {
      totalExpense += amt;
      categories[r.category_name] = (categories[r.category_name] || 0) + amt;
      users[r.display_name] = (users[r.display_name] || 0) + amt;
    }
  });

  const net = totalIncome - totalExpense;

  let msg = `📊 สรุปการเงินประจำเดือน\n📅 ประจำเดือน: ${monthStr}\n\n`;
  msg += `💰 ภาพรวมเดือนนี้:\n`;
  msg += `  - รายรับสะสม: ${totalIncome.toLocaleString('th-TH')} บาท 💰\n`;
  msg += `  - รายจ่ายสะสม: ${totalExpense.toLocaleString('th-TH')} บาท 💸\n`;
  msg += `  - ยอดสุทธิสะสม: ${net >= 0 ? '+' : ''}${net.toLocaleString('th-TH')} บาท\n\n`;
  msg += `🏡 ภาพรวมสะสมของบ้านเรา:\n`;
  msg += `  - เงินคงเหลือทั้งหมด: ${overallBalance.toLocaleString('th-TH')} บาท 🐷\n\n`;

  if (Object.keys(categories).length > 0) {
    msg += `🛒 รายจ่ายแยกตามหมวดหมู่:\n`;
    for (const cat in categories) {
      msg += `  - ${cat}: ${categories[cat].toLocaleString('th-TH')} บาท\n`;
    }
    msg += `\n`;
  }

  if (Object.keys(users).length > 0) {
    msg += `👤 รายจ่ายแยกตามคนบันทึก:\n`;
    for (const user in users) {
      msg += `  - ${user}: ${users[user].toLocaleString('th-TH')} บาท\n`;
    }
  }

  return msg;
}

// ฟังก์ชันสร้างรายงานสรุปรายจ่ายประจำวัน
async function generateDailySummaryReport(userId = null) {
  // ดึงวันที่ปัจจุบันตามเวลาประเทศไทย (GMT+7) เพื่อความถูกต้องของข้อมูลและป้องกันปัญหาเขตเวลาเซิร์ฟเวอร์ต่างประเทศ
  const bangkokDate = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Bangkok' }));
  const yyyy = bangkokDate.getFullYear();
  const mm = String(bangkokDate.getMonth() + 1).padStart(2, '0');
  const dd = String(bangkokDate.getDate()).padStart(2, '0');
  const todayThStr = `${yyyy}-${mm}-${dd}`;
  const todayStr = bangkokDate.toLocaleDateString('th-TH', { day: 'numeric', month: 'long', year: 'numeric' });

  // 1. ดึงรายการของวันที่ทำรายการปัจจุบัน (ตามเขตเวลาประเทศไทย)
  let dailyQuery = `
    SELECT t.amount, t.type, t.payment_method, c.name as category_name, u.display_name
    FROM transactions t
    JOIN categories c ON t.category_id = c.id
    JOIN users u ON t.user_id = u.id
    WHERE t.transaction_date = ?
  `;
  const dailyParams = [todayThStr];
  if (userId) {
    dailyQuery += ` AND t.user_id = ? `;
    dailyParams.push(userId);
  }
  const [rows] = await db.query(dailyQuery, dailyParams);

  // 2. ดึงยอดค้างชำระบัตรเครดิตสะสมรวม
  let creditQuery = `
    SELECT SUM(amount) as total_unpaid
    FROM transactions
    WHERE payment_method = 'credit' AND credit_status = 'unpaid'
  `;
  const creditParams = [];
  if (userId) {
    creditQuery += ` AND user_id = ? `;
    creditParams.push(userId);
  }
  const [creditRows] = await db.query(creditQuery, creditParams);
  
  const totalUnpaidCredit = creditRows[0].total_unpaid ? parseFloat(creditRows[0].total_unpaid) : 0;

  // 3. ดึงยอดรายรับ/รายจ่ายของเดือนปัจจุบัน (ตามเวลาประเทศไทย)
  const currentYear = yyyy;
  const currentMonth = mm;
  let monthlyQuery = `
    SELECT t.amount, t.type, t.payment_method
    FROM transactions t
    WHERE MONTH(t.transaction_date) = ? AND YEAR(t.transaction_date) = ?
  `;
  const monthlyParams = [currentMonth, currentYear];
  if (userId) {
    monthlyQuery += ` AND t.user_id = ? `;
    monthlyParams.push(userId);
  }
  const [monthlyRows] = await db.query(monthlyQuery, monthlyParams);

  let monthlyIncome = 0;
  let monthlyExpense = 0;
  monthlyRows.forEach(r => {
    const amt = parseFloat(r.amount);
    if (r.type === 'income') {
      monthlyIncome += amt;
    } else {
      if (r.payment_method !== 'credit') {
        monthlyExpense += amt;
      }
    }
  });

  // 4. ดึงยอดคงเหลือทั้งหมด (All-time overall balance)
  let overallQuery = `
    SELECT 
      SUM(CASE WHEN type = 'income' THEN amount ELSE 0 END) as totalIncome,
      SUM(CASE WHEN type = 'expense' AND payment_method != 'credit' THEN amount ELSE 0 END) as totalExpense
    FROM transactions
  `;
  const overallParams = [];
  if (userId) {
    overallQuery += ` WHERE user_id = ? `;
    overallParams.push(userId);
  }
  const [overallRows] = await db.query(overallQuery, overallParams);
  const overallBalance = (parseFloat(overallRows[0].totalIncome) || 0) - (parseFloat(overallRows[0].totalExpense) || 0);

  if (rows.length === 0) {
    let msg = `📊 สรุปการเงินประจำวัน\n📅 วันที่: ${todayStr}\n\n`;
    msg += `🌸 วันนี้ยังไม่มีรายการเงินบันทึกเข้ามาเลยจ้า บ้านเราประหยัดสุดๆ!\n\n`;
    msg += `🏡 ภาพรวมสะสมของบ้านเรา:\n`;
    msg += `  - เงินคงเหลือทั้งหมด: ${overallBalance.toLocaleString('th-TH')} บาท 🐷\n`;
    msg += `  - รายรับรวมเดือนนี้: ${monthlyIncome.toLocaleString('th-TH')} บาท 💼\n`;
    msg += `  - รายจ่ายรวมเดือนนี้: ${monthlyExpense.toLocaleString('th-TH')} บาท 🛒\n\n`;
    msg += `💳 บัตรเครดิตค้างชำระสะสม: ${totalUnpaidCredit.toLocaleString('th-TH')} บาท 💳`;
    return msg;
  }

  let totalIncome = 0;
  let totalExpense = 0;
  const categories = {};
  const users = {};

  rows.forEach(r => {
    const amt = parseFloat(r.amount);
    if (r.type === 'income') {
      totalIncome += amt;
    } else {
      // หักเงินสดจริงเฉพาะเมื่อไม่ใช่วิธีรูดบัตร (credit) เพื่อให้ตรงกับหน้าแดชบอร์ด
      if (r.payment_method !== 'credit') {
        totalExpense += amt;
      }
      // จัดกลุ่มรายจ่ายตามหมวดหมู่
      categories[r.category_name] = (categories[r.category_name] || 0) + amt;
      // จัดกลุ่มรายจ่ายตามสมาชิกในบ้าน
      users[r.display_name] = (users[r.display_name] || 0) + amt;
    }
  });

  const net = totalIncome - totalExpense;

  let msg = `📊 สรุปการเงินประจำวัน\n📅 วันที่: ${todayStr}\n\n`;
  msg += `💰 ภาพรวมวันนี้:\n`;
  msg += `  - รายรับรวม: ${totalIncome.toLocaleString('th-TH')} บาท 💰\n`;
  msg += `  - รายจ่ายรวม: ${totalExpense.toLocaleString('th-TH')} บาท 💸\n`;
  msg += `  - ยอดสุทธิวันนี้: ${net >= 0 ? '+' : ''}${net.toLocaleString('th-TH')} บาท\n\n`;

  msg += `🏡 ภาพรวมสะสมของบ้านเรา:\n`;
  msg += `  - เงินคงเหลือทั้งหมด: ${overallBalance.toLocaleString('th-TH')} บาท 🐷\n`;
  msg += `  - รายรับรวมเดือนนี้: ${monthlyIncome.toLocaleString('th-TH')} บาท 💼\n`;
  msg += `  - รายจ่ายรวมเดือนนี้: ${monthlyExpense.toLocaleString('th-TH')} บาท 🛒\n\n`;

  if (Object.keys(categories).length > 0) {
    msg += `🛒 รายจ่ายแยกตามหมวดหมู่:\n`;
    for (const cat in categories) {
      msg += `  - ${cat}: ${categories[cat].toLocaleString('th-TH')} บาท\n`;
    }
    msg += `\n`;
  }

  if (Object.keys(users).length > 0) {
    msg += `👤 รายจ่ายแยกตามคนบันทึก:\n`;
    for (const user in users) {
      msg += `  - ${user}: ${users[user].toLocaleString('th-TH')} บาท\n`;
    }
    msg += `\n`;
  }

  msg += `💳 บัตรเครดิตค้างชำระสะสม: ${totalUnpaidCredit.toLocaleString('th-TH')} บาท 💳`;
  
  return msg;
}

// ฟังก์ชันสำหรับส่ง Push Message ไปยัง LINE
function sendPushMessageToLine(token, to, messageText) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({
      to: to,
      messages: [{ type: 'text', text: messageText }]
    });

    const options = {
      hostname: 'api.line.me',
      port: 443,
      path: '/v2/bot/message/push',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'Content-Length': Buffer.byteLength(data)
      }
    };

    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        if (res.statusCode === 200) {
          resolve(body);
        } else {
          reject(new Error(`LINE API returned status ${res.statusCode}: ${body}`));
        }
      });
    });

    req.on('error', (e) => reject(e));
    req.write(data);
    req.end();
  });
}

// ฟังก์ชันรวมในการส่งสรุปรายงานประจำวัน
async function sendDailySummaryToLine() {
  const token = process.env.LINE_BOT_ACCESS_TOKEN;

  if (!token) {
    console.warn('⚠️ ไม่สามารถส่งสรุป LINE ได้เนื่องจากขาดการตั้งค่า LINE_BOT_ACCESS_TOKEN ในไฟล์ .env');
    return false;
  }

  // รวบรวมเป้าหมายที่ต้องการส่งข้อความแบบไม่ซ้ำกัน
  const destinations = new Set();

  try {
    // ดึง line_id ทั้งหมดของสมาชิกที่มีการเชื่อมต่อไว้
    const [rows] = await db.query('SELECT line_id FROM users WHERE line_id IS NOT NULL AND line_id != ""');
    rows.forEach(r => {
      if (r.line_id && r.line_id.trim() !== '') {
        destinations.add(r.line_id.trim());
      }
    });
  } catch (error) {
    console.error('⚠️ เกิดข้อผิดพลาดในการดึงข้อมูล line_id จากฐานข้อมูล:', error.message);
  }

  // ถ้ามีคีย์เริ่มต้นใน .env ให้ใส่ไว้เป็นตัวเลือกสำรองหรือส่งคู่ขนานกันด้วย
  if (process.env.LINE_BOT_DESTINATION_ID) {
    destinations.add(process.env.LINE_BOT_DESTINATION_ID.trim());
  }

  if (destinations.size === 0) {
    console.warn('⚠️ ไม่สามารถส่งสรุป LINE ได้เนื่องจากไม่มีข้อมูล LINE User ID หรือ Group ID ในฐานข้อมูลและไฟล์ .env');
    return false;
  }

  try {
    let successCount = 0;
    
    // วนลูปส่งหาผู้รับทุกคนทีละคน
    for (const dest of destinations) {
      try {
        // ค้นหา user_id จาก dest (line_id)
        const [users] = await db.query('SELECT id FROM users WHERE line_id = ?', [dest]);
        const userId = users.length > 0 ? users[0].id : null;
        
        const summaryText = await generateDailySummaryReport(userId);
        await sendPushMessageToLine(token, dest, summaryText);
        console.log(`✅ ส่งสรุปรายวันไปยัง LINE ID: ${dest} เรียบร้อยแล้ว!`);
        successCount++;
      } catch (sendError) {
        console.error(`❌ ข้อผิดพลาดในการส่งรายงานสรุปไปยัง LINE ID: ${dest} ->`, sendError.message);
      }
    }

    return successCount > 0;
  } catch (error) {
    console.error('❌ ข้อผิดพลาดในการส่งรายงานสรุป LINE:', error.message);
    return false;
  }
}

// API Endpoint สำหรับเรียกทดสอบส่งแบบแมนนวลจากหน้าบ้าน
router.post('/send-summary', requireLogin, async (req, res) => {
  const success = await sendDailySummaryToLine();
  if (success) {
    res.json({ success: true, message: 'ส่งรายงานสรุปรายจ่ายประจำวันไปยัง LINE เรียบร้อยแล้ว!' });
  } else {
    res.status(500).json({ success: false, message: 'ส่งข้อมูลไม่สำเร็จ กรุณาตรวจสอบการตั้งค่า LINE Token หรือ Destination ID ในไฟล์ .env' });
  }
});

// Helper สำหรับทำความสะอาดข้อความในการหาหมวดหมู่
function cleanText(txt) {
  if (!txt) return '';
  return txt.replace(/[\u{1F300}-\u{1F9FF}]/gu, '').replace(/[^\w\u0E00-\u0E7F]/g, '').trim().toLowerCase();
}

// รายชื่อบัตรเครดิต/เดบิตที่รองรับ (ชื่อแบบย่อ และแบบเต็ม)
// เพิ่มชื่อบัตรที่นี่เพื่อขยายการรองรับในอนาคต
const KNOWN_CREDIT_CARDS = [
  // Truemoney / Truepay
  { pattern: /truepay\s+next/i, name: 'Truepay Next' },
  { pattern: /truepay/i, name: 'Truepay' },
  { pattern: /truemoney/i, name: 'TrueMoney' },
  // KBank
  { pattern: /kbank/i, name: 'KBank' },
  { pattern: /กสิกร/i, name: 'KBank' },
  // SCB
  { pattern: /\bscb\b/i, name: 'SCB' },
  { pattern: /ไทยพาณิชย์/i, name: 'SCB' },
  // Bangkok Bank / BBL
  { pattern: /\bbbl\b/i, name: 'BBL' },
  { pattern: /กรุงเทพ/i, name: 'BBL' },
  // Krungsri / Bay
  { pattern: /\bbay\b/i, name: 'Krungsri' },
  { pattern: /กรุงศรี/i, name: 'Krungsri' },
  // Krungthai / KTB
  { pattern: /\bktb\b/i, name: 'KTB' },
  { pattern: /กรุงไทย/i, name: 'KTB' },
  // TTB
  { pattern: /\bttb\b/i, name: 'TTB' },
  // UOB
  { pattern: /\buob\b/i, name: 'UOB' },
  // CITI
  { pattern: /\bciti\b/i, name: 'Citi' },
  // AMEX
  { pattern: /\bamex\b/i, name: 'AMEX' },
  { pattern: /american\s*express/i, name: 'AMEX' },
];

// ฟังก์ชันตรวจจับวิธีชำระเงินและชื่อบัตรเครดิตจากข้อความ
// รูปแบบที่รองรับ:
//   "จ่ายค่าน้ำ 500 Truepay Next"     → credit, Truepay Next
//   "อาหาร 80 credit KBank"           → credit, KBank
//   "ค่าน้ำมัน 1500 บัตร กสิกร"      → credit, KBank
//   "เงินเดือน 25000 โอน"             → transfer
//   "อาหาร 80"                        → cash (ค่าเริ่มต้น)
function detectPaymentMethod(text) {
  // 1. ตรวจสอบว่าเป็นเงินสด (cash) หรือโอนเงิน (transfer) โดยชัดเจน
  if (/\b(?:เงินสด|cash|สด)\b/i.test(text)) {
    return { paymentMethod: 'cash', creditCardName: null };
  }
  if (/\b(?:โอน|transfer|พร้อมเพย์|promptpay|qr)\b/i.test(text)) {
    return { paymentMethod: 'transfer', creditCardName: null };
  }

  // 2. ตรวจสอบบัตรเครดิตจากรายชื่อที่รู้จัก (ตรวจก่อน keyword "credit" เพื่อรองรับชื่อบัตรเปล่าๆ)
  for (const card of KNOWN_CREDIT_CARDS) {
    if (card.pattern.test(text)) {
      return { paymentMethod: 'credit', creditCardName: card.name };
    }
  }

  // 3. ตรวจสอบ keyword บัตรเครดิต/เดบิตทั่วไป แล้วดึงชื่อบัตรหลัง keyword
  const creditKeywordMatch = text.match(/\b(?:credit|เครดิต|บัตรเครดิต|บัตร|debit|เดบิต)\s+([\w\u0E00-\u0E7F]+(?:\s+[\w\u0E00-\u0E7F]+)?)/i);
  if (creditKeywordMatch) {
    const rawCardName = creditKeywordMatch[1].trim();
    // ตรวจสอบอีกครั้งว่าชื่อที่ดึงได้ตรงกับบัตรที่รู้จักหรือไม่
    for (const card of KNOWN_CREDIT_CARDS) {
      if (card.pattern.test(rawCardName)) {
        return { paymentMethod: 'credit', creditCardName: card.name };
      }
    }
    // ใช้ชื่อบัตรที่พิมพ์มาโดยตรง (จำกัด 50 ตัวอักษร)
    return { paymentMethod: 'credit', creditCardName: rawCardName.substring(0, 50) };
  }

  // 4. ตรวจสอบ keyword บัตรเดี่ยวๆ โดยไม่มีชื่อตาม
  if (/\b(?:credit|เครดิต|บัตรเครดิต|บัตร|debit|เดบิต)\b/i.test(text)) {
    return { paymentMethod: 'credit', creditCardName: null };
  }

  // 5. ค่าเริ่มต้น: ชำระด้วยเงินสด
  return { paymentMethod: 'cash', creditCardName: null };
}

// ฟังก์ชันตรวจจับมื้ออาหารจากข้อความ
// รูปแบบที่รองรับ:
//   "อาหาร 80 เช้า ข้าวกะเพรา"   → meal: เช้า
//   "อาหารเช้า 150 กาแฟ"         → meal: เช้า
//   "มื้อกลางวัน 200"              → meal: กลางวัน
//   "ค่าอาหารเย็น 350 KFC"        → meal: เย็น
//   "สุกี้ 120 ดึก"                → meal: ดึก
//   "อาหาร 80"                    → null (ไม่ระบุมื้อ)
function detectMealType(text) {
  const t = text.toLowerCase();

  // คำหลัก: มื้อเช้า
  if (/(?:มื้อเช้า|อาหารเช้า|\bเช้า\b|breakfast|morning)/i.test(text)) {
    return 'เช้า';
  }

  // คำหลัก: มื้อกลางวัน
  if (/(?:มื้อกลางวัน|อาหารกลางวัน|ค่าอาหารกลางวัน|กลางวัน|lunch|afternoon)/i.test(text)) {
    return 'กลางวัน';
  }

  // คำหลัก: มื้อเย็น
  if (/(?:มื้อเย็น|อาหารเย็น|ค่าอาหารเย็น|\bเย็น\b|dinner|evening)/i.test(text)) {
    return 'เย็น';
  }

  // คำหลัก: มื้อดึก
  if (/(?:มื้อดึก|อาหารดึก|\bดึก\b|supper|midnight)/i.test(text)) {
    return 'ดึก';
  }

  // ไม่ระบุมื้อ
  return null;
}

// ฟังก์ชันวิเคราะห์ข้อความแชทเพื่อบันทึกรายการเงิน
async function parseMessage(text) {
  const parts = text.trim().split(/\s+/);
  
  // ค้นหาจำนวนเงิน (ค่าที่เป็นตัวเลขบวกตัวแรก)
  let amount = null;
  let amountIndex = -1;
  for (let i = 0; i < parts.length; i++) {
    const val = parseFloat(parts[i]);
    if (!isNaN(val) && isFinite(parts[i]) && val > 0) {
      amount = val;
      amountIndex = i;
      break;
    }
  }
  
  if (amount === null) {
    return null; // ไม่ใช่ข้อความสำหรับระบุยอดเงิน
  }
  
  // วิเคราะห์วิธีชำระเงินและบัตรเครดิตจากข้อความเต็ม (ก่อนตัด parts)
  const { paymentMethod, creditCardName } = detectPaymentMethod(text);

  // นำจำนวนเงินออกจากอาร์เรย์เพื่อไม่ให้กวนการหาคำอื่น
  parts.splice(amountIndex, 1);
  
  // ดึงหมวดหมู่ทั้งหมดจากฐานข้อมูล
  const [categories] = await db.query('SELECT * FROM categories');
  
  let matchedCategory = null;
  let categoryIndex = -1;
  
  // ค้นหาคำที่ตรงกับหมวดหมู่ในข้อความที่เหลือ
  for (let i = 0; i < parts.length; i++) {
    const partClean = cleanText(parts[i]);
    if (!partClean) continue;
    
    const found = categories.find(cat => {
      const catClean = cleanText(cat.name);
      return catClean.includes(partClean) || partClean.includes(catClean);
    });
    
    if (found) {
      matchedCategory = found;
      categoryIndex = i;
      break;
    }
  }
  
  // ลบหมวดหมู่ออกจากอาร์เรย์หากค้นพบ เพื่อใช้ส่วนที่เหลือเป็นรายละเอียด (description)
  if (matchedCategory) {
    parts.splice(categoryIndex, 1);
  } else {
    // ถ้าข้อความมีคำที่บ่งบอกถึงอาหาร ให้ fallback หมวด "ค่าอาหารและเครื่องดื่ม" ก่อน
    const foodKeywordMatch = /(?:ข้าว|กับข้าว|อาหาร|เครื่องดื่ม|กาแฟ|ชา|น้ำ|ก๋วยเตี๋ยว|โจ๊ก|สุกี้|ปิ้งย่าง|บุฟเฟ่|ร้านอาหาร|เบเกอรี่|ขนม|ผลไม้)/i.test(text);
    if (foodKeywordMatch) {
      matchedCategory = categories.find(cat => /(?:อาหาร|เครื่องดื่ม)/i.test(cat.name) && cat.type === 'expense') ||
                        categories.find(cat => cat.name.includes('อื่นๆ') && cat.type === 'expense') ||
                        categories.find(cat => cat.type === 'expense') ||
                        categories[0];
    } else {
      // หากไม่พบหมวดหมู่เลย ให้กำหนดค่าเริ่มต้นเป็น "รายจ่ายอื่นๆ"
      matchedCategory = categories.find(cat => cat.name.includes('อื่นๆ') && cat.type === 'expense') || 
                        categories.find(cat => cat.type === 'expense') || 
                        categories[0];
    }
  }
  
  // ตรวจจับมื้ออาหารจากข้อความเต็มเสมอ (ไม่ผูกกับหมวดหมู่)
  const mealType = detectMealType(text);

  // ตรวจจับผู้รับเงินในครอบครัว (recipient)
  let recipient = null;
  const isFamilyAllowance = text.includes('ให้ครอบครัว') || (matchedCategory && matchedCategory.name === 'ให้ครอบครัว');
  if (isFamilyAllowance) {
    if (/(?:แม่|เมีย|ภรรยา|แฟน)/.test(text)) {
      recipient = 'แม่';
    } else if (/(?:ลูก|เด็ก)/.test(text)) {
      recipient = 'ลูก';
    } else if (/(?:ย่า|ยาย)/.test(text)) {
      recipient = 'ย่า';
    } else if (/(?:ญาติ|พี่|น้อง)/.test(text)) {
      recipient = 'ญาติ';
    }
  }

  // รวม parts ที่เหลือเป็น description เบื้องต้น
  let description = parts.join(' ').trim() || null;

  // --- ทำความสะอาด description: ลบคำที่เกี่ยวกับวิธีชำระเงิน, มื้ออาหาร และผู้รับเงินออก ---
  if (description) {
    // ลบชื่อบัตรเครดิตที่รู้จัก (ทำก่อน เพราะบางชื่อเป็น multi-word เช่น "Truepay Next")
    for (const card of KNOWN_CREDIT_CARDS) {
      description = description.replace(new RegExp(card.pattern.source, 'gi'), '');
    }

    // ลบ keyword วิธีชำระเงินทั่วไป
    description = description.replace(/\b(?:credit|เครดิต|บัตรเครดิต|บัตร|debit|เดบิต|เงินสด|cash|สด|โอน|transfer|พร้อมเพย์|promptpay|qr)\b/gi, '');

    // ลบ keyword มื้ออาหาร
    description = description.replace(/(?:มื้อเช้า|อาหารเช้า|\bเช้า\b|breakfast|morning|มื้อกลางวัน|อาหารกลางวัน|ค่าอาหารกลางวัน|\bกลางวัน\b|lunch|afternoon|มื้อเย็น|อาหารเย็น|ค่าอาหารเย็น|\bเย็น\b|dinner|evening|มื้อดึก|อาหารดึก|\bดึก\b|supper|midnight)/gi, '');

    // ลบ keyword ผู้รับเงินในครอบครัว
    if (recipient) {
      description = description.replace(/(?:แม่|เมีย|ภรรยา|แฟน|ลูก|เด็ก|ย่า|ยาย|ญาติ|พี่|น้อง)/g, '');
    }

    // ทำความสะอาด space ที่เหลือ
    description = description.replace(/\s+/g, ' ').trim() || null;
  }

  return {
    amount,
    category: matchedCategory,
    description,
    paymentMethod,
    creditCardName,
    mealType,
    recipient
  };
}

// LINE Webhook Endpoint (raw body ถูกดักจับจาก server.js ก่อน express.json() แล้ว)
router.post('/webhook', async (req, res) => {
  // ✅ LINE กำหนดว่า webhook ต้องตอบ 200 เสมอ จึง res.send('OK') ก่อนแล้วค่อย process
  res.status(200).send('OK');

  const token = process.env.LINE_BOT_ACCESS_TOKEN;
  // LINE Bot (Messaging API) ใช้ Channel Secret ของ Messaging API channel
  // ไม่ใช่ LINE_CHANNEL_SECRET ซึ่งเป็นของ LINE Login channel
  const channelSecret = process.env.LINE_BOT_CHANNEL_SECRET || process.env.LINE_CHANNEL_SECRET;

  const rawBody = req.body; // Buffer จาก express.raw
  const signature = req.headers['x-line-signature'];

  // --- Verify LINE Signature (ถ้ามี secret ตั้งค่าไว้) ---
  if (channelSecret && signature) {
    const expectedSig = crypto
      .createHmac('sha256', channelSecret)
      .update(rawBody)
      .digest('base64');

    if (expectedSig !== signature) {
      console.warn('⚠️ LINE Webhook: Signature ไม่ตรง! ข้ามการ process event');
      console.warn(`   → ตรวจสอบ LINE_BOT_CHANNEL_SECRET ใน .env`);
      console.warn(`   → Received : ${signature ? signature.substring(0, 20) + '...' : 'none'}`);
      console.warn(`   → Expected : ${expectedSig.substring(0, 20)}...`);
      return; // ตอบ 200 ไปแล้ว แต่ไม่ process
    }
    console.log('✅ LINE Webhook: Signature ถูกต้อง');
  } else if (!signature) {
    console.warn('⚠️ LINE Webhook: ไม่มี X-Line-Signature (อาจเป็น test request)');
  }

  let events;
  try {
    const parsed = Buffer.isBuffer(rawBody) ? JSON.parse(rawBody.toString()) : rawBody;
    events = parsed.events;
  } catch (e) {
    console.error('❌ LINE Webhook: parse body ล้มเหลว', e.message);
    return;
  }

  if (!events || !Array.isArray(events)) {
    return;
  }


  for (const event of events) {
    if (event.type === 'message') {
      const replyToken = event.replyToken;
      const lineUserId = event.source.userId;

      try {
        // 1. ตรวจสอบว่ามีผู้ใช้งานที่ผูก line_id นี้ไว้หรือไม่
        const [users] = await db.query('SELECT id, display_name FROM users WHERE line_id = ?', [lineUserId]);
        
        if (users.length === 0) {
          await sendReplyMessageToLine(token, replyToken, 
            `สวัสดีค่ะ! 🌸 บัญชี LINE ของคุณยังไม่ได้เชื่อมต่อกับระบบ "สมุดบัญชีบ้านเรา"\n\n` +
            `กรุณาเข้าสู่ระบบผ่านเว็บไซต์และทำการ "ผูกบัญชี LINE" ก่อนเริ่มส่งรายการเข้ามานะคะ!`
          );
          continue;
        }

        const user = users[0];

        // --- กรณีส่งข้อความตัวอักษร ---
        if (event.message.type === 'text') {
          const messageText = event.message.text.trim();

          // ตรวจสอบคำสั่งขอลิงค์ URL
          if (/^(ลิงค์|ลิงก์|ลิงค|url|link|ขอลิงค์|ขอลิงก์|ขอลิงค|ขอ\s*url|ขอ\s*link)$/i.test(messageText)) {
            await sendReplyMessageToLine(token, replyToken, 'https://apphub2025.com/exapp/');
            continue;
          }

          // ตรวจสอบคีย์เวิร์ดคำสั่งคู่มือการใช้งาน
          if (messageText === 'วิธีใช้' || messageText === 'ช่วยเหลือ' || messageText.toLowerCase() === 'help' || messageText === 'เมนู') {
            const helpMsg = 
              `📖 คู่มือการใช้งานบอทสมุดบัญชีบ้านเรา\n\n` +
              `💰 1. บันทึกรายรับ-รายจ่าย (เงินสด)\n` +
              `พิมพ์: [หมวดหมู่หรือคำอธิบาย] [จำนวนเงิน] [รายละเอียดอื่น]\n` +
              `ตัวอย่าง:\n` +
              `• "อาหาร 80 ข้าวกะเพรา"\n` +
              `• "เดินทาง 45 รถไฟฟ้า"\n` +
              `• "รายรับอื่นๆ 15000 เงินเดือน"\n\n` +
              `💳 2. บันทึกรายจ่ายด้วยบัตรเครดิต\n` +
              `ระบุชื่อบัตรต่อท้ายได้เลย ระบบจะจับโดยอัตโนมัติ\n` +
              `ตัวอย่าง:\n` +
              `• "จ่ายค่าน้ำ 500 Truepay Next"\n` +
              `• "อาหาร 350 credit KBank"\n` +
              `• "ค่าไฟ 1200 บัตร SCB"\n` +
              `• "ช้อปปิ้ง 2500 บัตรเครดิต Krungsri"\n` +
              `บัตรที่รองรับ: KBank, SCB, BBL, Krungsri, KTB, TTB, UOB, Citi, AMEX, Truepay, TrueMoney\n\n` +
              `🍽️ 3. ระบุมื้ออาหาร\n` +
              `เพิ่มคำว่า "เช้า", "กลางวัน", "เย็น" หรือ "ดึก" ต่อท้ายได้เลย\n` +
              `ตัวอย่าง:\n` +
              `• "อาหาร 80 เช้า ข้าวกะเพรา"\n` +
              `• "อาหารเย็น 350 สุกี้"\n` +
              `• "กาแฟ 65 มื้อเช้า Truepay Next"\n` +
              `• "มื้อกลางวัน 200 credit KBank"\n\n` +
              `⚡ 4. บันทึกชาร์จไฟรถ EV\n` +
              `พิมพ์คำว่า "ชาร์จ" ร่วมกับยอดเงิน และข้อมูลแบตเตอรี่ หรือเลขไมล์\n` +
              `ตัวอย่าง:\n` +
              `• "ชาร์จไฟ 350 ปตท แบต 20-80"\n` +
              `• "ชาร์จ 450 Elexa 120kw แบต 15-85 วิ่ง 54200"\n\n` +
              `📊 5. เรียกดูรายงานสรุป (ฟรี)\n` +
              `• พิมพ์ "สรุป" เพื่อดูรายงานประจำวันนี้\n` +
              `• พิมพ์ "สรุปเดือนนี้" เพื่อดูรายงานของเดือนนี้\n\n` +
              `🗑️ 6. ยกเลิกรายการล่าสุด\n` +
              `• พิมพ์ "ลบ" หรือ "ยกเลิก" เพื่อลบรายการเงินตัวล่าสุดที่คุณเพิ่งพิมพ์เข้าไปค่ะ`;
            
            await sendReplyMessageToLine(token, replyToken, helpMsg);
            continue;
          }

          // ตรวจสอบคีย์เวิร์ดคำสั่งรายงานสรุปทางการเงิน
          if (messageText === 'สรุป' || messageText === 'สรุปวันนี้') {
            try {
              const report = await generateDailySummaryReport(user.id);
              await sendReplyMessageToLine(token, replyToken, report);
            } catch (summaryErr) {
              console.error('Failed to generate daily summary:', summaryErr);
              await sendReplyMessageToLine(token, replyToken, '❌ เกิดข้อผิดพลาดในการดึงรายงานสรุปรายวัน');
            }
            continue;
          }

          if (messageText === 'สรุปเดือนนี้') {
            try {
              const report = await generateMonthlySummaryReport(user.id);
              await sendReplyMessageToLine(token, replyToken, report);
            } catch (summaryErr) {
              console.error('Failed to generate monthly summary:', summaryErr);
              await sendReplyMessageToLine(token, replyToken, '❌ เกิดข้อผิดพลาดในการดึงรายงานสรุปรายเดือน');
            }
            continue;
          }

          if (messageText === 'ลบ' || messageText === 'ยกเลิก' || messageText.toLowerCase() === 'undo') {
            try {
              // 1. ค้นหารายการล่าสุดของผู้ใช้งานท่านนี้
              const [lastTrans] = await db.query(
                `SELECT t.id, t.amount, t.description, t.transaction_date, c.name as category_name
                 FROM transactions t
                 JOIN categories c ON t.category_id = c.id
                 WHERE t.user_id = ? 
                 ORDER BY t.id DESC LIMIT 1`, 
                [user.id]
              );

              if (lastTrans.length === 0) {
                await sendReplyMessageToLine(token, replyToken, '❌ ไม่พบรายการเงินที่บันทึกโดยคุณในระบบค่ะ');
              } else {
                const item = lastTrans[0];
                
                // 2. ทำการลบรายการเงิน (ตาราง ev_logs จะโดนลบตามอัติโนมัติเนื่องจากติด ON DELETE CASCADE)
                await db.query('DELETE FROM transactions WHERE id = ? AND user_id = ?', [item.id, user.id]);

                let replyMsg = `🗑️ ยกเลิกและลบรายการล่าสุดสำเร็จแล้วค่ะ!\n\n`;
                replyMsg += `💵 ยอดเงิน: ${parseFloat(item.amount).toLocaleString('th-TH')} บาท\n`;
                replyMsg += `🏷️ หมวดหมู่: ${item.category_name}\n`;
                if (item.description) replyMsg += `📝 รายละเอียด: ${item.description}\n`;
                replyMsg += `📅 วันที่: ${new Date(item.transaction_date).toLocaleDateString('th-TH', { day: 'numeric', month: 'long', year: 'numeric' })}`;

                await sendReplyMessageToLine(token, replyToken, replyMsg);
              }
            } catch (err) {
              console.error('Failed to undo last transaction:', err);
              await sendReplyMessageToLine(token, replyToken, '❌ เกิดข้อผิดพลาดในการยกเลิกรายการล่าสุด');
            }
            continue;
          }

          // คำสั่ง "ลงบัญชี" หรือ "ลงรายการ" → แสดงคู่มือค่าอาหารพร้อมมื้ออาหาร
          if (messageText === 'ลงบัญชี' || messageText === 'ลงรายการ' || /\bลงบัญชี\b/.test(messageText)) {
            const foodGuideMsg =
              `🍽️ วิธีลงบัญชีค่าอาหาร\n\n` +
              `รูปแบบ: [ชื่อร้าน/เมนู] [ยอดเงิน] [มื้อ] [บัตร]\n\n` +
              `🌅 มื้อเช้า (พิมพ์: เช้า / มื้อเช้า / อาหารเช้า)\n` +
              `• "โจ๊ก 50 เช้า"\n` +
              `• "กาแฟ 65 มื้อเช้า Truepay Next"\n` +
              `• "อาหารเช้า 120 KFC"\n\n` +
              `☀️ มื้อกลางวัน (พิมพ์: กลางวัน / มื้อกลางวัน)\n` +
              `• "ข้าวผัด 80 กลางวัน"\n` +
              `• "มื้อกลางวัน 150 credit KBank"\n\n` +
              `🌇 มื้อเย็น (พิมพ์: เย็น / มื้อเย็น / อาหารเย็น)\n` +
              `• "สุกี้ 350 เย็น"\n` +
              `• "อาหารเย็น 200 Maybay Truepay Next"\n\n` +
              `🌙 มื้อดึก (พิมพ์: ดึก / มื้อดึก / อาหารดึก)\n` +
              `• "สุกี้ 120 ดึก"\n` +
              `• "โจ๊กหมู 90 มื้อดึก KBank"\n\n` +
              `💡 ไม่ระบุมื้อก็ได้ ระบบจะบันทึกโดยไม่ระบุมื้อค่ะ\n` +
              `📖 พิมพ์ "วิธีใช้" เพื่อดูคู่มือครบถ้วน`;

            await sendReplyMessageToLine(token, replyToken, foodGuideMsg);
            continue;
          }

          // แยกข้อความด้วยการขึ้นบรรทัดใหม่
          const lines = messageText.split('\n').map(l => l.trim()).filter(l => l.length > 0);
          const parsedLines = [];

          // วนลูปวิเคราะห์แต่ละบรรทัด
          for (const line of lines) {
            const parsedLine = await parseMessage(line);
            if (parsedLine) {
              // แนบข้อความเดิมของบรรทัดนี้ไปด้วยเพื่อใช้ตรวจสอบ EV charging ในภายหลัง
              parsedLine.originalText = line;
              parsedLines.push(parsedLine);
            }
          }

          if (parsedLines.length === 0) {
            // หากส่งข้อความทั่วไปที่ไม่มีตัวเลขเงิน ไม่ต้องทำรายการบันทึก แต่อาจตอบคู่มือวิธีพิมพ์
            await sendReplyMessageToLine(token, replyToken,
              `📝 พิมพ์บันทึกรายจ่ายได้ง่ายๆ เช่น:\n` +
              `• "อาหาร 80 ข้าวกะเพรา" (ไม่ระบุมื้อ)\n` +
              `• "อาหาร 80 เช้า ข้าวกะเพรา" 🌅\n` +
              `• "อาหารเย็น 350 สุกี้" 🌇\n` +
              `• "กาแฟ 65 มื้อเช้า Truepay Next"\n` +
              `• "เดินทาง 45 รถไฟฟ้า"\n` +
              `• "จ่ายค่าน้ำ 500 Truepay Next"\n` +
              `• "รายรับอื่นๆ 15000 เงินเดือน"\n` +
              `💡 พิมพ์ "ลงบัญชี" เพื่อดูคู่มือค่าอาหารพร้อมมื้ออาหาร\n` +
              `📖 พิมพ์ "วิธีใช้" เพื่อดูคู่มือเพิ่มเติม`
            );
            continue;
          }

          const connection = await db.getConnection();
          try {
            await connection.beginTransaction();
            const transactionDate = new Date().toISOString().slice(0, 10); // วันนี้ YYYY-MM-DD
            const savedItems = [];

            for (const parsed of parsedLines) {
              const { amount, category, description, paymentMethod, creditCardName, mealType, recipient, originalText } = parsed;

              // ตรวจสอบว่าเป็นรายการชาร์จไฟรถ EV หรือไม่
              const isEVCharging = /(?:ชาร์จไฟรถ|ชาร์จไฟ|ชาร์จ|ตู้ชาร์จ|ev)/i.test(originalText);
              let targetCategoryId = category.id;
              let targetCategoryName = category.name;
              let targetCategoryType = category.type;

              if (isEVCharging) {
                // ดึงหมวดหมู่ "ชาร์จไฟรถ EV ⚡" มาแทนหมวดหมู่ที่วิเคราะห์ได้ปกติ
                const [evCat] = await db.query("SELECT id, name, type FROM categories WHERE name LIKE '%ชาร์จไฟรถ EV%' LIMIT 1");
                if (evCat.length > 0) {
                  targetCategoryId = evCat[0].id;
                  targetCategoryName = evCat[0].name;
                  targetCategoryType = evCat[0].type;
                }
              }

              // กำหนด credit_status ตามวิธีชำระเงิน
              const creditStatus = paymentMethod === 'credit' ? 'unpaid' : 'none';
              const finalCreditCardName = paymentMethod === 'credit' ? creditCardName : null;

              // 1. บันทึกลงตาราง transactions
              const [tResult] = await connection.query(
                `INSERT INTO transactions (user_id, amount, type, category_id, transaction_date, description, payment_method, credit_status, credit_card_name, meal_type, recipient) 
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [user.id, amount, targetCategoryType, targetCategoryId, transactionDate, description, paymentMethod, creditStatus, finalCreditCardName, mealType || null, recipient || null]
              );
              const transactionId = tResult.insertId;

              // 2. ถ้าเป็นรายการชาร์จไฟรถ EV ให้บันทึกข้อมูลตู้ชาร์จ/แบตเตอรี่ เพิ่มเติมใน ev_logs
              let evDetails = null;
              if (isEVCharging) {
                evDetails = parseEVDetails(originalText, amount);
                await connection.query(
                  `INSERT INTO ev_logs (transaction_id, station_name, charger_power, energy_delivered, start_battery, end_battery, odometer) 
                   VALUES (?, ?, ?, ?, ?, ?, ?)`,
                  [
                    transactionId,
                    evDetails.station_name,
                    evDetails.charger_power,
                    evDetails.energy_delivered,
                    evDetails.start_battery,
                    evDetails.end_battery,
                    evDetails.odometer
                  ]
                );
              }

              savedItems.push({
                amount,
                targetCategoryName,
                targetCategoryType,
                paymentMethod,
                finalCreditCardName,
                mealType,
                recipient,
                description,
                isEVCharging,
                evDetails
              });
            }

            await connection.commit();

            // 3. ส่งข้อความยืนยันความสำเร็จ
            let replyMsg = `✅ บันทึกสำเร็จแล้ว ${savedItems.length} รายการค่ะ!\n`;
            replyMsg += `👤 ผู้บันทึก: ${user.display_name}\n`;

            savedItems.forEach((item, index) => {
              const typeLabel = item.targetCategoryType === 'income' ? 'รายรับ 💰' : 'รายจ่าย 💸';
              const payMethodLabel = item.paymentMethod === 'credit'
                ? `💳 บัตรเครดิต${item.finalCreditCardName ? ` (${item.finalCreditCardName})` : ''}`
                : item.paymentMethod === 'transfer'
                ? '📲 โอนเงิน'
                : '💵 เงินสด';

              replyMsg += `\n${index + 1}️⃣ ${item.targetCategoryName}`;
              if (item.recipient) {
                const recipientIcons = { 'ย่า': '👵', 'แม่': '👩', 'ลูก': '👦', 'ญาติ': '👥' };
                const icon = recipientIcons[item.recipient] || '👤';
                replyMsg += ` (${icon} ${item.recipient})`;
              }
              replyMsg += `\n   💵 ${item.amount.toLocaleString('th-TH')} บาท (${typeLabel})`;
              replyMsg += `\n   💳 ชำระด้วย: ${payMethodLabel}`;

              if (item.mealType) {
                const mealEmoji = item.mealType === 'เช้า' ? '🌅' : item.mealType === 'กลางวัน' ? '☀️' : item.mealType === 'เย็น' ? '🌇' : '🌙';
                replyMsg += `\n   ${mealEmoji} มื้ออาหาร: มื้อ${item.mealType}`;
              }

              if (item.isEVCharging && item.evDetails) {
                const details = item.evDetails;
                if (details.station_name) replyMsg += `\n   🔌 สถานี: ${details.station_name}`;
                if (details.charger_power) replyMsg += `\n   ⚡ กำลังไฟ: ${details.charger_power} kW`;
                if (details.energy_delivered) replyMsg += `\n   🔋 พลังงานที่ชาร์จ: ${details.energy_delivered} kWh`;
                if (details.start_battery !== null && details.end_battery !== null) {
                  replyMsg += `\n   📈 แบตเตอรี่: ${details.start_battery}% ➜ ${details.end_battery}%`;
                }
                if (details.odometer) replyMsg += `\n   🚗 เลขไมล์รถ: ${details.odometer.toLocaleString('th-TH')} กม.`;
              }

              if (item.description && !item.isEVCharging) {
                replyMsg += `\n   📝 รายละเอียด: ${item.description}`;
              }
            });

            await sendReplyMessageToLine(token, replyToken, replyMsg);

          } catch (dbErr) {
            await connection.rollback();
            throw dbErr;
          } finally {
            connection.release();
          }
        }
        
        // --- กรณีส่งรูปภาพสลิป ---
        else if (event.message.type === 'image') {
          const messageId = event.message.id;
          const fileName = `slip_${Date.now()}_${messageId}.jpg`;
          const uploadDir = path.join(__dirname, '../public/uploads/slips');
          
          // สร้างโฟลเดอร์สำหรับเก็บสลิปถ้ายังไม่มี
          if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
          }
          
          const savePath = path.join(uploadDir, fileName);
          const relativePath = `/uploads/slips/${fileName}`; // พาธที่จะเก็บลงฐานข้อมูล

          try {
            // ทำการดาวน์โหลดและวิเคราะห์รูปภาพ
            await downloadLineImage(token, messageId, savePath);
            const amount = await processSlipOCR(savePath);

            const transactionDate = new Date().toISOString().slice(0, 10); // วันนี้ YYYY-MM-DD

            // ดึงหมวดหมู่สำหรับรายจ่ายอื่นๆ มาเป็นหมวดหมู่เริ่มต้น
            let [categories] = await db.query("SELECT id FROM categories WHERE name LIKE '%รายจ่ายอื่นๆ%' AND type = 'expense' LIMIT 1");
            
            // หากไม่พบหมวดหมู่ "รายจ่ายอื่นๆ" ให้ค้นหาหมวดหมู่รายจ่าย (expense) ใดก็ได้ในระบบ
            if (categories.length === 0) {
              [categories] = await db.query("SELECT id FROM categories WHERE type = 'expense' LIMIT 1");
            }
            // หากยังไม่พบอีก ให้ใช้หมวดหมู่ใดก็ได้ที่มีอยู่ในตาราง categories
            if (categories.length === 0) {
              [categories] = await db.query("SELECT id FROM categories LIMIT 1");
            }

            if (categories.length === 0) {
              throw new Error("ไม่พบข้อมูลหมวดหมู่ (Category) ใดๆ ในฐานข้อมูล กรุณาตั้งค่าหมวดหมู่ก่อนใช้งาน");
            }

            const categoryId = categories[0].id;

            if (amount && amount > 0) {
              await db.query(
                `INSERT INTO transactions (user_id, amount, type, category_id, transaction_date, description, payment_method, credit_status, slip_path) 
                 VALUES (?, ?, 'expense', ?, ?, 'บันทึกสลิปจาก LINE OA (สแกนอัตโนมัติ)', 'cash', 'none', ?)`,
                [user.id, amount, categoryId, transactionDate, relativePath]
              );

              let replyMsg = `✅ สแกนและบันทึกสลิปสำเร็จแล้วค่ะ!\n`;
              replyMsg += `👤 ผู้บันทึก: ${user.display_name}\n`;
              replyMsg += `💵 ยอดเงิน: ${amount.toLocaleString('th-TH')} บาท\n`;
              replyMsg += `📝 รายละเอียด: บันทึกสลิปจาก LINE OA (สแกนอัตโนมัติ)\n`;
              replyMsg += `📸 รูปภาพสลิปถูกเก็บเข้าระบบแล้ว`;
              await sendReplyMessageToLine(token, replyToken, replyMsg);
            } else {
              // บันทึกภาพไว้ก่อนแต่เซ็ตยอดเงินเป็น 0
              await db.query(
                `INSERT INTO transactions (user_id, amount, type, category_id, transaction_date, description, payment_method, credit_status, slip_path) 
                 VALUES (?, 0.00, 'expense', ?, ?, 'สลิปจาก LINE OA (ไม่พบยอดเงิน)', 'cash', 'none', ?)`,
                [user.id, categoryId, transactionDate, relativePath]
              );

              let replyMsg = `⚠️ บันทึกรูปภาพสลิปเรียบร้อยแล้วค่ะ!\n`;
              replyMsg += `👤 ผู้บันทึก: ${user.display_name}\n`;
              replyMsg += `❌ ระบบอ่านยอดเงินไม่สำเร็จ ขอแนะนำให้ตรวจทานยอดเงินและแก้ไขในระบบนะจ๊ะ`;
              await sendReplyMessageToLine(token, replyToken, replyMsg);
            }
          } catch (downloadErr) {
            console.error('Download or OCR failed:', downloadErr);
            const errMsg = `❌ เกิดข้อผิดพลาดในการรับภาพสลิป: ${downloadErr.message}\n${downloadErr.stack ? downloadErr.stack.split('\n')[0] : ''}`;
            await sendReplyMessageToLine(token, replyToken, errMsg);
          }
        }
      } catch (err) {
        console.error('Webhook event error:', err);
        try {
          await sendReplyMessageToLine(token, event.replyToken, `❌ เกิดข้อผิดพลาดในการบันทึกข้อมูล กรุณาลองใหม่อีกครั้งค่ะ`);
        } catch (replyErr) {
          console.error('Failed to send error reply:', replyErr);
        }
      }
    }
  }
});

// ฟังก์ชันส่ง Reply Message กลับไปยัง LINE
function sendReplyMessageToLine(token, replyToken, messageText) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({
      replyToken: replyToken,
      messages: [{ type: 'text', text: messageText }]
    });

    const options = {
      hostname: 'api.line.me',
      port: 443,
      path: '/v2/bot/message/reply',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
        'Content-Length': Buffer.byteLength(data)
      }
    };

    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        if (res.statusCode === 200) {
          resolve(body);
        } else {
          reject(new Error(`LINE API returned status ${res.statusCode}: ${body}`));
        }
      });
    });

    req.on('error', (e) => reject(e));
    req.write(data);
    req.end();
  });
}

module.exports = {
  router,
  sendDailySummaryToLine,
  generateDailySummaryReport
};
