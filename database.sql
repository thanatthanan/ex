-- สร้างฐานข้อมูล
CREATE DATABASE IF NOT EXISTS `family_expense` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE `family_expense`;

-- 1. ตารางผู้ใช้ในครอบครัว
CREATE TABLE IF NOT EXISTS `users` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `username` VARCHAR(50) NOT NULL UNIQUE,
  `password` VARCHAR(255) NOT NULL,
  `display_name` VARCHAR(100) NOT NULL,
  `avatar` VARCHAR(255) DEFAULT 'avatar_default.png',
  `line_id` VARCHAR(255) UNIQUE DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. ตารางหมวดหมู่รายการ
CREATE TABLE IF NOT EXISTS `categories` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(100) NOT NULL,
  `name_en` VARCHAR(100) DEFAULT NULL,
  `type` ENUM('income', 'expense') NOT NULL,
  `icon` VARCHAR(50) DEFAULT 'fa-question',
  `color` VARCHAR(7) DEFAULT '#888888',
  `sort_order` INT DEFAULT 0,
  `parent_category` VARCHAR(100) DEFAULT NULL,
  `parent_category_en` VARCHAR(100) DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. ตารางบันทึกการเงิน
CREATE TABLE IF NOT EXISTS `transactions` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL,
  `amount` DECIMAL(10,2) NOT NULL,
  `type` ENUM('income', 'expense') NOT NULL,
  `category_id` INT NOT NULL,
  `transaction_date` DATE NOT NULL,
  `description` TEXT,
  `payment_method` VARCHAR(20) DEFAULT 'cash',
  `credit_status` VARCHAR(20) DEFAULT 'none',
  `credit_card_name` VARCHAR(50) DEFAULT NULL,
  `meal_type` VARCHAR(20) DEFAULT NULL,
  `recipient` VARCHAR(50) DEFAULT NULL,
  `slip_path` VARCHAR(255) DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  FOREIGN KEY (`category_id`) REFERENCES `categories` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. ตารางประวัติการชาร์จรถ EV
CREATE TABLE IF NOT EXISTS `ev_logs` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `transaction_id` INT NOT NULL,
  `station_name` VARCHAR(255) DEFAULT NULL,
  `station_branch` VARCHAR(100) DEFAULT NULL,
  `station_cabinet` VARCHAR(50) DEFAULT NULL,
  `charger_power` INT DEFAULT NULL,
  `energy_delivered` DECIMAL(5,2) DEFAULT NULL,
  `start_battery` INT DEFAULT NULL,
  `end_battery` INT DEFAULT NULL,
  `odometer` INT DEFAULT NULL,
  FOREIGN KEY (`transaction_id`) REFERENCES `transactions` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ใส่ข้อมูลหมวดหมู่ตั้งต้น (Default Categories)
INSERT INTO `categories` (`name`, `name_en`, `type`, `icon`, `color`, `sort_order`, `parent_category`, `parent_category_en`) VALUES
-- รายรับ (Income)
('เงินเดือน/รายได้หลัก', 'Salary / Primary Income', 'income', 'fa-wallet', '#A8E6CF', 10, 'รายรับหลัก 💼', 'Primary Income 💼'),
('ธุรกิจส่วนตัว/ขายของ', 'Business / Sales', 'income', 'fa-store', '#DED2F9', 20, 'รายรับหลัก 💼', 'Primary Income 💼'),
('เงินปันผล/ดอกเบี้ย', 'Dividends / Interest', 'income', 'fa-chart-line', '#FFD3B6', 30, 'รายรับอื่นๆ 💸', 'Other Income 💸'),
('รายได้เสริมอื่นๆ', 'Other Income', 'income', 'fa-hand-holding-usd', '#FFAAA6', 40, 'รายรับอื่นๆ 💸', 'Other Income 💸'),

-- รายจ่าย (Expense)
('ค่าบ้าน', 'Rent / Mortgage', 'expense', 'fa-home', '#FFAAA6', 10, 'ที่อยู่อาศัย & สาธารณูปโภค 🏠', 'Housing & Utilities 🏠'),
('ค่าเดินทาง', 'Travel / Commute', 'expense', 'fa-bus', '#FFD3B6', 20, 'การเดินทาง & ยานพาหนะ 🚗', 'Travel & Vehicles 🚗'),
('น้ำมันรถ', 'Fuel / Gas', 'expense', 'fa-gas-pump', '#FFD3B6', 25, 'การเดินทาง & ยานพาหนะ 🚗', 'Travel & Vehicles 🚗'),
('ชาร์จไฟรถ EV ⚡', 'EV Charging ⚡', 'expense', 'fa-bolt', '#7BE495', 30, 'การเดินทาง & ยานพาหนะ 🚗', 'Travel & Vehicles 🚗'),
('ค่าอาหารและเครื่องดื่ม', 'Food & Drinks', 'expense', 'fa-utensils', '#FF8B94', 40, 'อาหาร & เครื่องดื่ม 🍔', 'Food & Drinks 🍔'),
('ค่าน้ำประปา', 'Water Bill', 'expense', 'fa-droplet', '#90E0EF', 50, 'ที่อยู่อาศัย & สาธารณูปโภค 🏠', 'Housing & Utilities 🏠'),
('ค่าไฟฟ้า', 'Electricity Bill', 'expense', 'fa-lightbulb', '#FAD02C', 60, 'ที่อยู่อาศัย & สาธารณูปโภค 🏠', 'Housing & Utilities 🏠'),
('อินเทอร์เน็ตมือถือ', 'Mobile Data Bill', 'expense', 'fa-mobile-screen-button', '#A2D2FF', 70, 'ที่อยู่อาศัย & สาธารณูปโภค 🏠', 'Housing & Utilities 🏠'),
('อินเทอร์เน็ตบ้าน', 'Home Internet Bill', 'expense', 'fa-house-signal', '#A2D2FF', 75, 'ที่อยู่อาศัย & สาธารณูปโภค 🏠', 'Housing & Utilities 🏠'),
('ของใช้ในบ้าน', 'Household Goods', 'expense', 'fa-shopping-basket', '#FFE5B4', 80, 'ของใช้ & ครอบครัว 🏠', 'Home & Family 🏠'),
('ให้ครอบครัว', 'Family Allowance', 'expense', 'fa-people-roof', '#FFC6FF', 90, 'ของใช้ & ครอบครัว 🏠', 'Home & Family 🏠'),
('เงินออม / กองทุน 💰', 'Savings / Funds 💰', 'expense', 'fa-piggy-bank', '#FFB5B5', 100, 'การเงิน การออม & ประกัน 💰', 'Finance, Savings & Insurance 💰'),
('ประกัน / ประกันสังคม 🛡️', 'Insurance / Social Security 🛡️', 'expense', 'fa-shield-halved', '#A2D2FF', 120, 'การเงิน การออม & ประกัน 💰', 'Finance, Savings & Insurance 💰'),
('ชำระบัตรเครดิต/สินเชื่อ 💳', 'Credit Card / Loan Payment 💳', 'expense', 'fa-credit-card', '#FFB5B5', 130, 'การเงิน การออม & ประกัน 💰', 'Finance, Savings & Insurance 💰'),
('ค่าใช้จ่ายดูแลสุขภาพ', 'Healthcare', 'expense', 'fa-heartbeat', '#FF8B94', 140, 'สุขภาพ & การศึกษา 🏥', 'Health & Education 🏥'),
('การศึกษา/เล่าเรียน', 'Education', 'expense', 'fa-graduation-cap', '#A8E6CF', 150, 'สุขภาพ & การศึกษา 🏥', 'Health & Education 🏥'),
('ความบันเทิง', 'Entertainment', 'expense', 'fa-gamepad', '#DED2F9', 160, 'บันเทิง ภาษี & อื่นๆ ⚙️', 'Entertainment, Taxes & Others ⚙️'),
('ช้อปปิ้ง', 'Shopping', 'expense', 'fa-bag-shopping', '#DED2F9', 165, 'บันเทิง ภาษี & อื่นๆ ⚙️', 'Entertainment, Taxes & Others ⚙️'),
('ภาษี 📝', 'Taxes 📝', 'expense', 'fa-file-invoice-dollar', '#FFAAA6', 170, 'บันเทิง ภาษี & อื่นๆ ⚙️', 'Entertainment, Taxes & Others ⚙️'),
('รายจ่ายอื่นๆ ⚙️', 'Other Expenses ⚙️', 'expense', 'fa-ellipsis-h', '#C3B1E1', 180, 'บันเทิง ภาษี & อื่นๆ ⚙️', 'Entertainment, Taxes & Others ⚙️');
