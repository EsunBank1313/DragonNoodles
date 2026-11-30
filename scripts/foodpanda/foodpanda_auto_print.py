#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
龍城麵線 (Dragon Noodles) - Foodpanda (熊貓外送) 即時訂單偵測與自動熱感應出單守護進程
功能：
1. 使用本地保存的 Chrome Cookie 與 Session 在背景持續監看 Foodpanda 商家訂單看板
2. 攔截 API 與訂單看板即時新單
3. 自動以出單機列印外送專用貼袋備餐單
4. 發出提醒音效通知店員
5. 自動將訂單同步至 POS 雲端資料庫 (Supabase)，使收銀機與廚房即時聯動！
"""

import os
import sys
import json
import re
import asyncio
import urllib.request
import urllib.parse
from datetime import datetime
from playwright.async_api import async_playwright
from foodpanda_printer import generate_foodpanda_ticket_html, print_ticket_via_chrome, print_ticket_via_powershell

if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')
if hasattr(sys.stderr, 'reconfigure'):
    sys.stderr.reconfigure(encoding='utf-8')

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
PROFILE_DIR = os.path.join(ROOT_DIR, "foodpanda_chrome_profile")
CONFIG_PATH = os.path.join(ROOT_DIR, "config_foodpanda_print.json")
PRINTED_LOG_PATH = os.path.join(ROOT_DIR, "foodpanda_printed_orders.json")
LOG_FILE = os.path.join(ROOT_DIR, "foodpanda_auto_print.log")
LOCK_FILE = os.path.join(ROOT_DIR, "foodpanda_auto_print.lock")

SUPABASE_URL = "https://ctenchhzlnewhivauumk.supabase.co"
SUPABASE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImN0ZW5jaGh6bG5ld2hpdmF1dW1rIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODg3NjUzNTYsImV4cCI6MjEwNDM0MTM1Nn0.V65m3c8GTQSrMBaWdG40DBq4LIq7RZnx7igcipYkH1k"

CHROME_PATH = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
if not os.path.exists(CHROME_PATH):
    CHROME_PATH = r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"

def log(msg):
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {msg}"
    print(line)
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:
        pass

def play_alert_sound():
    try:
        import winsound
        winsound.Beep(1400, 200)
        winsound.Beep(1900, 450)
    except Exception:
        pass

def is_pid_alive(pid):
    try:
        import ctypes
        kernel32 = ctypes.windll.kernel32
        h = kernel32.OpenProcess(0x1000, False, pid)
        if not h:
            return False
        code = ctypes.c_ulong()
        kernel32.GetExitCodeProcess(h, ctypes.byref(code))
        kernel32.CloseHandle(h)
        return code.value == 259
    except Exception:
        return False

def acquire_single_instance_lock():
    if os.path.exists(LOCK_FILE):
        try:
            with open(LOCK_FILE, "r", encoding="utf-8") as f:
                content = f.read().strip()
                if content.isdigit():
                    old_pid = int(content)
                    if old_pid != os.getpid() and is_pid_alive(old_pid):
                        return False
        except Exception:
            pass
        try:
            os.remove(LOCK_FILE)
        except Exception:
            pass

    try:
        with open(LOCK_FILE, "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
            f.flush()
        return True
    except Exception:
        return False

def load_config():
    if os.path.exists(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            pass
    return {
        "printer_name": "",
        "paper_width": "58mm",
        "show_price": False,
        "sound_alert": True,
        "check_interval_seconds": 15
    }

def load_printed_set():
    if os.path.exists(PRINTED_LOG_PATH):
        try:
            with open(PRINTED_LOG_PATH, "r", encoding="utf-8") as f:
                return set(json.load(f))
        except Exception:
            pass
    return set()

def save_printed_order(order_key):
    s = load_printed_set()
    s.add(str(order_key).strip())
    try:
        with open(PRINTED_LOG_PATH, "w", encoding="utf-8") as f:
            json.dump(list(s), f, ensure_ascii=False, indent=2)
    except Exception:
        pass

last_synced_fp_signatures = {}

INIT_FIX_SCRIPT = """
(() => {
    const getShellBase = () => {
        const link = document.querySelector('link[href*="/_/plugins/shell/"]');
        if (link && link.href) {
            return link.href.replace(/remoteEntry\\.js.*$/, '');
        }
        return 'https://partner.foodpanda.com/_/plugins/shell/2.8.30/';
    };
    const desc = Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, 'src');
    if (desc && desc.set) {
        Object.defineProperty(HTMLScriptElement.prototype, 'src', {
            configurable: true,
            enumerable: true,
            get: desc.get,
            set(val) {
                if (typeof val === 'string' && val.includes('cloudflareinsights.com/beacon.min.js/')) {
                    if (val.endsWith('.js')) {
                        val = val.replace(/https?:\\/\\/static\\.cloudflareinsights\\.com\\/beacon\\.min\\.js\\//, getShellBase());
                    } else {
                        return;
                    }
                }
                return desc.set.call(this, val);
            }
        });
    }
})();
"""

def get_recent_order_by_number(order_number, select_cols="id,order_number,total,status,remarks,items,created_at"):
    try:
        today_str = datetime.now().strftime("%Y-%m-%d")
        today_start_iso = f"{today_str}T00:00:00+08:00"
        if "created_at" not in select_cols:
            select_cols = f"{select_cols},created_at"
        # 加上當日時間區間 created_at >= today_start_iso 搭配主鍵 id.desc 索引與 limit=150，避免跨日舊單浪費流量與超過35單後跌出查詢視窗
        encoded_iso = urllib.parse.quote(f"gte.{today_start_iso}")
        url = f"{SUPABASE_URL}/rest/v1/orders?select={select_cols}&created_at={encoded_iso}&order=id.desc&limit=150"
        req = urllib.request.Request(url, headers={
            "apikey": SUPABASE_KEY,
            "Authorization": f"Bearer {SUPABASE_KEY}"
        })
        with urllib.request.urlopen(req, timeout=20) as res:
            data = json.loads(res.read().decode("utf-8"))
            for row in data:
                if row.get("order_number") == order_number:
                    ca = str(row.get("created_at") or "")
                    try:
                        dt_tw = datetime.fromisoformat(ca.replace("Z", "+00:00")).astimezone()
                        row_date = dt_tw.strftime("%Y-%m-%d")
                    except Exception:
                        row_date = ca[:10]
                    if row_date == today_str:
                        return row
            return None
    except Exception:
        return None

def check_order_exists_in_db(order_number):
    return get_recent_order_by_number(order_number, "id,order_number") is not None

def update_foodpanda_order_status_in_db(order_number, new_status, cancel_reason=""):
    try:
        existing = get_recent_order_by_number(order_number)
        if not existing:
            return False

        if existing.get("status") == new_status:
            return True

        current_remarks = existing.get("remarks") or ""
        tag = f"[熊貓外送已取消: {cancel_reason}]" if cancel_reason else "[熊貓外送已取消]"
        updated_remarks = current_remarks
        if tag not in updated_remarks:
            updated_remarks = f"{current_remarks} {tag}".strip()

        patch_payload = {
            "status": new_status,
            "remarks": updated_remarks
        }
        url = f"{SUPABASE_URL}/rest/v1/orders?id=eq.{existing['id']}"
        req_data = json.dumps(patch_payload).encode("utf-8")
        req_patch = urllib.request.Request(url, data=req_data, headers={
            "apikey": SUPABASE_KEY,
            "Authorization": f"Bearer {SUPABASE_KEY}",
            "Content-Type": "application/json",
            "Prefer": "return=representation"
        }, method="PATCH")
        with urllib.request.urlopen(req_patch, timeout=20) as res:
            if res.status in (200, 204):
                log(f"  ✓ [{order_number}] 雲端訂單狀態已更新為: {new_status} ({tag})")
                return True
    except Exception as e:
        log(f"⚠️ 更新訂單狀態出錯: {e}")
        return False

def update_existing_foodpanda_order_in_db(order_data, config=None, raw_state=""):
    """當已印出/已存在之熊貓訂單發生異動（改單、增減品項、調整金額、退款或取消）時，即時更新 Supabase 雲端資料庫並視需要加印更新單"""
    order_number = order_data["order_number"]
    display_id = order_data["display_id"]
    sig = (
        round(float(order_data.get("total_price") or 0), 1),
        len(order_data.get("items") or []),
        str(raw_state),
        bool(order_data.get("is_cancelled", False))
    )
    if last_synced_fp_signatures.get(order_number) == sig:
        return False

    try:
        existing = get_recent_order_by_number(order_number)
        if not existing:
            last_synced_fp_signatures[order_number] = sig
            return False
        last_synced_fp_signatures[order_number] = sig
        curr_total = float(existing.get("total") or 0)
        new_total = float(order_data.get("total_price") or 0)
        curr_status = existing.get("status") or "received"
        is_cancelled = order_data.get("is_cancelled", False)

        curr_items_obj = existing.get("items", {})
        curr_cart = curr_items_obj.get("cart", []) if isinstance(curr_items_obj, dict) else []
        new_cart = order_data.get("items", [])

        # 檢查是否有品項數、品項內容或金額變動
        items_changed = False
        if len(curr_cart) != len(new_cart):
            items_changed = True
        else:
            for c_it, n_it in zip(curr_cart, new_cart):
                if (c_it.get("name") != n_it.get("name") or 
                    int(c_it.get("quantity", 1)) != int(n_it.get("quantity", 1)) or 
                    abs(float(c_it.get("price", 0)) - float(n_it.get("price", 0))) >= 1.0):
                    items_changed = True
                    break

        total_changed = abs(curr_total - new_total) >= 1.0
        is_completed = any(k in raw_state for k in ["PICKED_UP", "DELIVERED", "COMPLETED", "FULFILLED"])
        status_to_complete = is_completed and curr_status != "completed"
        status_to_cancel = is_cancelled and curr_status != "cancelled"
        status_changed = status_to_complete or status_to_cancel

        if not items_changed and not total_changed and not status_changed:
            return False

        log(f"🔔 偵測到 Foodpanda 既有訂單 [{order_number}] 內容/狀態異動: 品項變動={items_changed}, 金額變動={total_changed}, 狀態更新={status_changed} ({raw_state})")

        patch_payload = {}
        remarks_parts = []
        if existing.get("remarks"):
            remarks_parts.append(existing["remarks"])

        if status_to_cancel:
            patch_payload["status"] = "cancelled"
            tag = f"[熊貓外送已取消: {raw_state}]" if raw_state else "[熊貓外送已取消]"
            if tag not in existing.get("remarks", ""):
                remarks_parts.append(tag)
        elif status_to_complete:
            patch_payload["status"] = "completed"

        if items_changed or total_changed:
            patch_payload["total"] = int(round(new_total))
            update_tag = "[熊貓單據已更新]"
            if update_tag not in existing.get("remarks", ""):
                remarks_parts.append(update_tag)

            orig_tot = int(round(float(order_data.get("original_total", new_total))))
            net_pay = int(round(new_total))

            updated_items_obj = dict(curr_items_obj) if isinstance(curr_items_obj, dict) else {}
            updated_items_obj["cart"] = [
                {
                    "id": idx + 1,
                    "name": it["name"],
                    "quantity": it["quantity"],
                    "specs": it.get("specs", []),
                    "note": it.get("note", ""),
                    "price": it.get("price", 0),
                    "totalPrice": it.get("totalPrice", it.get("price", 0) * it.get("quantity", 1))
                } for idx, it in enumerate(new_cart)
            ]
            updated_items_obj["netPayout"] = net_pay
            updated_items_obj["originalTotal"] = orig_tot
            updated_items_obj["is_printed"] = False
            patch_payload["items"] = updated_items_obj

        if remarks_parts:
            patch_payload["remarks"] = " | ".join(remarks_parts)

        if not patch_payload:
            return False

        url = f"{SUPABASE_URL}/rest/v1/orders?id=eq.{existing['id']}"
        req_data = json.dumps(patch_payload).encode("utf-8")
        req_patch = urllib.request.Request(url, data=req_data, headers={
            "apikey": SUPABASE_KEY,
            "Authorization": f"Bearer {SUPABASE_KEY}",
            "Content-Type": "application/json",
            "Prefer": "return=representation"
        }, method="PATCH")
        with urllib.request.urlopen(req_patch, timeout=10) as res:
            if res.status in (200, 204):
                log(f"  ✓ [{order_number}] 訂單更新已成功同步至 POS 雲端系統！")

                if items_changed and config:
                    try:
                        printer_name = config.get("printer_name") or None
                        if printer_name:
                            paper_width = config.get("paper_width", "58mm")
                            show_price = config.get("show_price", False)
                            html = generate_foodpanda_ticket_html(order_data, paper_width, show_price, is_update=True)
                            log(f"  🖨️ 正在傳送【改單更新單】至指定出單機 ({printer_name})...")
                            printed = print_ticket_via_chrome(html, printer_name)
                            if not printed:
                                print_ticket_via_powershell(html, printer_name)
                        else:
                            log(f"  ℹ️ [{order_number}] 改單已同步至雲端，設為待出單 (is_printed: False) 交由 POS 機端自動補印。")
                    except Exception as pr_err:
                        log(f"  ⚠️ 加印改單單據失敗: {pr_err}")

                return True
    except Exception as e:
        log(f"⚠️ 更新既有訂單異動出錯: {e}")
        return False

def sync_order_to_supabase(order_payload):
    try:
        url = f"{SUPABASE_URL}/rest/v1/orders"
        req_data = json.dumps([order_payload]).encode("utf-8")
        req = urllib.request.Request(url, data=req_data, headers={
            "apikey": SUPABASE_KEY,
            "Authorization": f"Bearer {SUPABASE_KEY}",
            "Content-Type": "application/json",
            "Prefer": "return=representation"
        })
        with urllib.request.urlopen(req, timeout=10) as res:
            return res.status in (200, 201)
    except Exception as e:
        log(f"同步至雲端資料庫失敗: {e}")
        return False

def parse_foodpanda_order_dict(val):
    """將 Foodpanda API 回傳之 JSON 物件解析為標準單據資料結構"""
    order_id = str(val.get("id") or val.get("order_id") or val.get("code") or val.get("order_code") or "").strip()
    external_id = str(val.get("externalId") or val.get("external_id") or (order_id if "-" in order_id and not order_id.startswith("oma_") else "")).strip()
    short_code = str(val.get("short_code") or val.get("shortCode") or val.get("pickup_code") or (order_id[-5:] if len(order_id) >= 5 else order_id)).strip()
    if not short_code:
        short_code = "PANDA"

    clean_short_code = short_code.replace("P-", "")
    order_number = f"P-{clean_short_code}"

    # 顧客資訊
    cust_data = val.get("customer") or val.get("customer_info") or {}
    if isinstance(cust_data, dict):
        full_n = f"{cust_data.get('lastName') or cust_data.get('last_name') or ''}{cust_data.get('firstName') or cust_data.get('first_name') or ''}".strip()
        customer_name = cust_data.get("name") or full_n or "熊貓 顧客"
    elif isinstance(cust_data, str) and cust_data:
        customer_name = cust_data
    else:
        customer_name = "熊貓 顧客"

    # 金額資訊
    payment_obj = val.get("payment") or {}
    total_val = None
    if isinstance(payment_obj, dict):
        total_val = payment_obj.get("total") or payment_obj.get("itemsTotalPrice") or payment_obj.get("amount")

    if not total_val:
        total_val = val.get("total_amount") or val.get("total") or val.get("price") or val.get("subtotal") or 0

    if isinstance(total_val, dict):
        total_price = float(total_val.get("amount") or total_val.get("value") or 0)
    else:
        try:
            total_price = float(re.sub(r"[^0-9.]", "", str(total_val)) or 0)
        except Exception:
            total_price = 0

    created_at = val.get("created_at") or val.get("placed_at") or val.get("order_time") or val.get("timestamp") or val.get("seenAt") or datetime.now().strftime("%Y-%m-%d %H:%M")
    if "T" in str(created_at):
        try:
            dt = datetime.fromisoformat(str(created_at).replace("Z", "+00:00")).astimezone()
            created_at = dt.strftime("%Y-%m-%d %H:%M")
        except Exception:
            pass

    overall_note = str(val.get("special_instructions") or val.get("notes") or val.get("remark") or val.get("comment") or "").strip()

    # 提取品項
    cart_items = []
    raw_items = val.get("items") or val.get("products") or val.get("order_items") or []
    for it in raw_items:
        if not isinstance(it, dict):
            continue
        name = str(it.get("name") or it.get("title") or it.get("item_name") or "餐點").strip()
        qty = int(it.get("quantity") or it.get("qty") or it.get("amount") or 1)
        item_note = str(it.get("special_instructions") or it.get("note") or it.get("instructions") or it.get("comment") or "").strip()

        # 規格 / 加料 / 選項
        specs = []
        if "大" in name:
            specs.append("大碗")
        elif "小" in name:
            specs.append("小碗")

        options = it.get("options") or it.get("selected_options") or it.get("modifiers") or []
        extra_price = 0.0
        for opt in options:
            if isinstance(opt, dict):
                opt_name = opt.get("name") or opt.get("title") or ""
                if opt_name and opt_name not in specs:
                    specs.append(opt_name)
                opt_p = opt.get("price") or opt.get("total") or 0
                try:
                    extra_price += float(opt_p)
                except Exception:
                    pass
            elif isinstance(opt, str) and opt and opt not in specs:
                specs.append(opt)

        raw_price = it.get("price") or it.get("unit_price") or it.get("total") or 0
        if isinstance(raw_price, dict):
            unit_price = float(raw_price.get("amount") or raw_price.get("value") or 0)
        else:
            try:
                unit_price = float(re.sub(r"[^0-9.]", "", str(raw_price)) or 0)
            except Exception:
                unit_price = 0

        item_unit_total = unit_price + (extra_price / qty if qty > 0 else extra_price)

        cart_items.append({
            "name": name,
            "quantity": qty,
            "specs": specs,
            "note": item_note,
            "price": item_unit_total,
            "totalPrice": item_unit_total * qty
        })

    # 提取品項小計 (Subtotal / 餐點原價)
    payment_obj = val.get("payment") or {}
    items_total_raw = payment_obj.get("itemsTotalPrice") or val.get("subtotal") or 0
    if not items_total_raw:
        items_total_raw = sum(it.get("price", 0) * it.get("quantity", 1) for it in cart_items)
    try:
        subtotal = float(re.sub(r"[^0-9.]", "", str(items_total_raw)) or 0)
    except Exception:
        subtotal = 0.0

    # 預估收益 (店家淨實收) 計算
    # 1. 優先檢查 API 是否已直接提供預估收益
    direct_payout = (
        val.get("estimated_earnings") or val.get("estimatedEarnings") or
        val.get("vendor_payout") or val.get("vendorPayout") or
        val.get("payout") or val.get("net_payout") or
        payment_obj.get("vendorPayout") or payment_obj.get("estimatedEarnings")
    )
    if direct_payout:
        try:
            net_payout = float(re.sub(r"[^0-9.]", "", str(direct_payout)) or 0)
        except Exception:
            net_payout = 0.0
    else:
        # 2. 依龍城麵線 Foodpanda Partner 結算模型精準計算：
        # 有折扣券時實收為小計之 52.8% (例如 $201 -> $106, $305 -> $161, $267 -> $141)
        # 無折扣時實收約為小計之 65.7% (扣除 32%佣金與營業稅)
        has_discount = bool(val.get("discounts")) or (payment_obj.get("total") and float(payment_obj.get("total", 0)) < subtotal)
        rate = 0.528 if has_discount else 0.657
        net_payout = subtotal * rate

    final_total = int(round(net_payout))
    original_total = int(round(subtotal))

    # 預約單 / 預定取餐時間
    is_preorder = bool(val.get("preorder"))
    raw_pickup = val.get("transport", {}).get("pickupTime") or val.get("deliverAt") or val.get("pickup_time") or ""
    pickup_time_str = ""
    if raw_pickup:
        try:
            p_dt = datetime.fromisoformat(str(raw_pickup).replace("Z", "+00:00"))
            p_dt_tw = p_dt.astimezone()
            pickup_time_str = p_dt_tw.strftime("%H:%M")
        except Exception:
            pickup_time_str = str(raw_pickup)

    # 訂單狀態與取消判斷
    raw_state = str(val.get("state") or val.get("status") or "").upper()
    is_cancelled = any(k in raw_state for k in ["CANCEL", "REJECT", "VOID", "REFUND", "ABORT"])

    return {
        "order_id": order_id,
        "external_id": external_id,
        "display_id": clean_short_code,
        "short_code": clean_short_code,
        "order_number": order_number,
        "customer_name": customer_name,
        "created_at": created_at,
        "total_price": final_total,
        "original_total": original_total,
        "net_payout": final_total,
        "state": raw_state,
        "is_cancelled": is_cancelled,
        "is_preorder": is_preorder,
        "pickup_time": pickup_time_str,
        "items": cart_items,
        "note": overall_note
    }

async def process_new_foodpanda_order(order_data, config):
    display_id = order_data["display_id"]
    order_number = order_data["order_number"]
    customer_name = order_data["customer_name"]

    log(f"🔔 偵測到 Foodpanda 新訂單 [{order_number}] 顧客: {customer_name}，品項數: {len(order_data['items'])}")

    # 1. 播放通知音效
    if config.get("sound_alert", True):
        play_alert_sound()

    # 2. 自動列印出單 (若有指定特定印表機則在後端執行；若未指定，交由店內 POS 機端自動出單)
    printer_name = config.get("printer_name") or None
    if printer_name:
        paper_width = config.get("paper_width", "58mm")
        show_price = config.get("show_price", False)
        html = generate_foodpanda_ticket_html(order_data, paper_width, show_price)
        log(f"  🖨️ 正在傳送單據至指定出單機 ({printer_name})...")
        printed = print_ticket_via_chrome(html, printer_name)
        if not printed:
            printed = print_ticket_via_powershell(html, printer_name)

        if printed:
            log(f"  ✓ [{order_number}] 熊貓外送單本機出單成功。")
        else:
            log(f"  ⚠️ [{order_number}] 本機列印指令發送失敗。")
    else:
        log(f"  ℹ️ [{order_number}] 設為待出單 (is_printed: False)，將由店內 POS 機端（平板/收銀端）即時自動列印。")

    # 3. 記錄已處理，防重複（保存唯一 order_id、externalId 與當日日期前綴單號，避免 deliveries-web 與 GraphQL 雙重入帳或兩位數單號跨日碰撞）
    today_prefix = datetime.now().strftime("%Y-%m-%d")
    if order_data.get("order_id"):
        save_printed_order(order_data["order_id"])
    if order_data.get("external_id"):
        save_printed_order(order_data["external_id"])
        save_printed_order(f"{today_prefix}_{order_data['external_id']}")
        ext_suffix = str(order_data["external_id"]).split("-")[-1].upper()
        if ext_suffix:
            save_printed_order(f"{today_prefix}_{ext_suffix}")
            save_printed_order(f"{today_prefix}_P-{ext_suffix}")
    save_printed_order(f"{today_prefix}_{display_id}")
    save_printed_order(f"{today_prefix}_{order_number}")

    # 4. 同步至 Supabase POS 雲端
    if not check_order_exists_in_db(order_number):
        is_preorder = order_data.get("is_preorder", False)
        pickup_time = order_data.get("pickup_time", "")
        orig_tot = int(round(float(order_data.get("original_total", order_data["total_price"]))))
        net_pay = int(order_data["total_price"])
        
        remarks_parts = []
        if is_preorder or pickup_time:
            remarks_parts.append(f"預約取餐: {pickup_time}" if pickup_time else "預約單")
        remarks_parts.append(f"熊貓單號: {display_id} (實收: ${net_pay}, 原額: ${orig_tot})")
        remarks_str = " | ".join(remarks_parts)

        raw_state = str(order_data.get("state") or "").upper()
        if order_data.get("is_cancelled"):
            order_status = "cancelled"
        else:
            # 新入帳且尚未列印 (is_printed: False) 之訂單一律先設為 received，確保 pos_online_auto_print 必定列印出單
            order_status = "received"

        db_payload = {
            "order_number": order_number,
            "total": net_pay,
            "type": "foodpanda",
            "status": order_status,
            "payment_status": "paid",
            "payment_method": "foodpanda",
            "cashier_name": "Foodpanda 平台",
            "remarks": remarks_str,
            "created_at": datetime.now().astimezone().isoformat(),
            "items": {
                "source": "foodpanda",
                "customerName": customer_name,
                "is_printed": False,
                "storeCode": "dragon",
                "paymentMethod": "foodpanda",
                "isPreorder": is_preorder,
                "pickupTime": pickup_time,
                "originalTotal": orig_tot,
                "netPayout": net_pay,
                "remarks": remarks_str,
                "cart": [
                    {
                        "id": idx + 1,
                        "name": it["name"],
                        "quantity": it["quantity"],
                        "specs": it["specs"],
                        "note": it["note"],
                        "price": it.get("price", 0),
                        "totalPrice": it.get("totalPrice", it.get("price", 0) * it["quantity"])
                    } for idx, it in enumerate(order_data["items"])
                ]
            }
        }
        if sync_order_to_supabase(db_payload):
            log(f"  ✓ [{order_number}] 已同步至龍城 POS 雲端系統（平板畫面自動顯示）。")

async def run_foodpanda_monitor():
    if not acquire_single_instance_lock():
        log("❌ 守護進程已在執行中，請勿重複啟動！")
        return

    config = load_config()
    interval = max(10, config.get("check_interval_seconds", 15))

    log("=" * 60)
    log("🚀 啟動 Foodpanda (熊貓外送) 即時訂單偵測與自動出單守護服務...")
    log(f"印表機: {config.get('printer_name') or 'Windows 預設印表機'}")
    log(f"紙張寬度: {config.get('paper_width', '58mm')}")
    log(f"輪詢檢查間隔: 每 {interval} 秒檢查一次")
    log(f"登入 Profile 目錄: {PROFILE_DIR}")
    log("=" * 60)

    if not os.path.exists(PROFILE_DIR):
        log("⚠️ 尚未偵測到 Foodpanda 登入設定檔！")
        log("👉 請先雙擊執行【1】開啟Foodpanda登入並保存Cookie.bat 完成首次登入。")

    # 使用螢幕外座標 (--window-position=-32000,-32000) 之真實渲染視窗模式 (headless=False)
    # 如此既不會在店長桌面上彈出視窗干擾操作，又能讓 Foodpanda GraphQL (vm-supergraph) 維持 200 OK 正常抓單！
    show_on_screen = "--show-window" in sys.argv
    chrome_args = ["--disable-blink-features=AutomationControlled"]
    if not show_on_screen:
        chrome_args.append("--window-position=-32000,-32000")

    while True:
        try:
            async with async_playwright() as p:
                context = await p.chromium.launch_persistent_context(
                    user_data_dir=PROFILE_DIR,
                    executable_path=CHROME_PATH if os.path.exists(CHROME_PATH) else None,
                    headless=False,
                    args=chrome_args
                )
                await context.add_init_script(INIT_FIX_SCRIPT)

                page = context.pages[0] if context.pages else await context.new_page()

                captured_orders = []
                graphql_summary_map = {}
                graphql_auth_headers = {}
                pending_graphql_click_ids = []
                _click_retry_counts = {}
                _next_retry_at_map = {}
                _pending_since_map = {}
                need_human_verification = False

                GET_ORDER_DETAILS_QUERY = """query GetOrderDetails($params: OrderReq!) {
  orders {
    order(input: $params) {
      returnOrderPin
      hasBillingData
      isProOrder
      order {
        orderId
        placedTimestamp
        status
        globalEntityId
        vendorId
        vendorName
        orderValue
        billableStatus
        delivery {
          provider
          location {
            AddressText
            city
            district
            postCode
            __typename
          }
          __typename
        }
        items {
          id: productId
          name
          parentName
          quantity
          unitPrice
          customerNotes
          lineItemTotal
          lineItemId
          options {
            id
            name
            quantity
            type
            unitPrice
            __typename
          }
          __typename
        }
        __typename
      }
      billing {
        billingStatus
        isCancelled
        estimatedVendorNetRevenue
        vendorPayout
        __typename
      }
      __typename
    }
    __typename
  }
}"""

                # 監聽網路回應，攔截即時訂單 API 與 GraphQL 歷史/今日完成訂單 API
                async def handle_response(response):
                    try:
                        url_lower = response.url.lower()
                        if "vm-supergraph.ap.prd.portal.restaurant/graphql" in url_lower and response.request.method == "POST":
                            try:
                                req_h = response.request.headers
                                if req_h.get("authorization"):
                                    for hk in ("authorization", "x-global-entity-id", "x-user-id", "x-rps-device", "x-vendor-id", "x-rps-client-app-name", "apollographql-client-version", "apollographql-client-name", "x-app-name", "x-app-version"):
                                        if req_h.get(hk):
                                            graphql_auth_headers[hk] = req_h[hk]
                            except Exception:
                                pass
                        # 匹配 Delivery Hero / Foodpanda 訂單 API 與 GraphQL Supergraph
                        if ("order" in url_lower or "vendor" in url_lower or "deliveries" in url_lower or "graphql" in url_lower) and response.request.method in ("GET", "POST"):
                            content_type = response.headers.get("content-type", "")
                            if "application/json" in content_type:
                                data = await response.json()
                                if isinstance(data, dict):
                                    if data.get("code") == "forbidden-error" or "perimeterx" in str(data.get("jsClientSrc", "")).lower():
                                        # 忽略舊版 deliveries-web 的彈窗錯誤，直接由下方 GraphQL (vm-supergraph) 200 OK 通道抓單
                                        return

                                    # 模式 0: Foodpanda Portal GraphQL (vm-supergraph.ap.prd.portal.restaurant/graphql)
                                    gql_orders = (data.get("data") or {}).get("orders") if isinstance(data.get("data"), dict) else None
                                    if isinstance(gql_orders, dict):
                                        list_res = gql_orders.get("listOrders")
                                        if isinstance(list_res, dict) and isinstance(list_res.get("orders"), list):
                                            today_tw = datetime.now().strftime("%Y-%m-%d")
                                            cur_printed = load_printed_set()
                                            for s_ord in list_res["orders"]:
                                                if not isinstance(s_ord, dict):
                                                    continue
                                                oid = str(s_ord.get("orderId") or "").strip()
                                                if not oid:
                                                    continue
                                                graphql_summary_map[oid] = s_ord
                                                placed_ts = str(s_ord.get("placedTimestamp") or "")
                                                ord_date = today_tw
                                                if "T" in placed_ts:
                                                    try:
                                                        ord_date = datetime.fromisoformat(placed_ts.replace("Z", "+00:00")).astimezone().strftime("%Y-%m-%d")
                                                    except Exception:
                                                        ord_date = placed_ts[:10]
                                                if ord_date == today_tw and oid not in cur_printed and f"{today_tw}_{oid}" not in cur_printed:
                                                    if oid not in pending_graphql_click_ids:
                                                        pending_graphql_click_ids.append(oid)

                                        detail_res = gql_orders.get("order")
                                        if isinstance(detail_res, dict) and isinstance(detail_res.get("order"), dict):
                                            d_ord = detail_res["order"]
                                            oid = str(d_ord.get("orderId") or "").strip()
                                            s_info = graphql_summary_map.get(oid, {})
                                            billing = s_info.get("billing") or {}
                                            net_rev = billing.get("netRevenue") or detail_res.get("billing", {}).get("estimatedVendorNetRevenue")
                                            sub_val = d_ord.get("orderValue") or s_info.get("subtotal") or 0
                                            short_suffix = oid.split("-")[-1].upper() if "-" in oid else oid[-4:].upper()
                                            def format_gql_item_name(it_obj):
                                                raw_n = str(it_obj.get("name") or "").strip()
                                                par_n = str(it_obj.get("parentName") or "").strip()
                                                if par_n and raw_n and par_n != raw_n and not raw_n.startswith(par_n):
                                                    return f"{par_n} - {raw_n}"
                                                return raw_n or par_n or "餐點"

                                            converted = {
                                                "id": oid,
                                                "externalId": oid,
                                                "shortCode": short_suffix,
                                                "timestamp": d_ord.get("placedTimestamp") or s_info.get("placedTimestamp"),
                                                "state": d_ord.get("status") or s_info.get("orderStatus") or "RECEIVED",
                                                "subtotal": sub_val,
                                                "estimated_earnings": net_rev,
                                                "customer": {"name": "熊貓自取顧客" if (d_ord.get("delivery", {}).get("provider") == "pickup") else "熊貓 顧客"},
                                                "items": [
                                                    {
                                                        "name": format_gql_item_name(it),
                                                        "quantity": int(it.get("quantity") or 1),
                                                        "price": float(it.get("unitPrice") or it.get("lineItemTotal") or 0),
                                                        "comment": it.get("customerNotes") or "",
                                                        "options": it.get("options") or []
                                                    }
                                                    for it in (d_ord.get("items") or []) if isinstance(it, dict)
                                                ]
                                            }
                                            captured_orders.append(converted)
                                        return

                                    # 模式 1: 陣列包裹在 orders / items / deliveries 欄位
                                    ord_list = data.get("orders") or data.get("deliveries") or data.get("items") or (data.get("data", {}).get("orders") if isinstance(data.get("data"), dict) else None) or []
                                    if isinstance(ord_list, list) and ord_list:
                                        # 依照進單時間由舊到新排序，確保當 API 同時回傳兩筆當日訂單時，必定先處理舊單並寫入 externalId，避免新單被 GraphQL 搶先印成重複單
                                        ord_list_sorted = sorted(
                                            [o for o in ord_list if isinstance(o, dict)],
                                            key=lambda x: str(x.get("timestamp") or x.get("created_at") or x.get("placed_at") or x.get("seenAt") or "")
                                        )
                                        for o in ord_list_sorted:
                                            if o.get("items") or o.get("products") or o.get("short_code") or o.get("shortCode"):
                                                captured_orders.append(o)
                                    # 模式 2: 單筆新訂單推送
                                    elif data.get("id") and (data.get("items") or data.get("products") or data.get("customer")):
                                        captured_orders.append(data)
                                elif isinstance(data, list) and data:
                                    valid_cnt = 0
                                    data_sorted = sorted(
                                        [o for o in data if isinstance(o, dict)],
                                        key=lambda x: str(x.get("timestamp") or x.get("created_at") or x.get("placed_at") or x.get("seenAt") or "")
                                    )
                                    for o in data_sorted:
                                        if o.get("items") or o.get("products") or o.get("short_code") or o.get("shortCode"):
                                            captured_orders.append(o)
                                            valid_cnt += 1
                                    if valid_cnt > 0:
                                        log(f"  📡 成功接收 Foodpanda 訂單列表 API ({valid_cnt} 筆近期訂單)")
                    except Exception:
                        pass

                page.on("response", handle_response)

                log("1. 連線至 Foodpanda 商家端訂單看板 (背景隱藏視窗 GraphQL 直連模式)...")
                try:
                    await page.goto("https://partner.foodpanda.com/orders", wait_until="domcontentloaded", timeout=45000)
                except Exception as e:
                    log(f"網頁載入提示: {e}")

                await asyncio.sleep(5)

                # 檢查是否被重導向至登入頁
                if "/login" in page.url.lower():
                    log("⚠️ 登入已失效或尚未登入 (跳轉至 /login)。")
                    log("👉 請先執行【1】開啟Foodpanda登入並保存Cookie.bat 重新登入！")
                    await context.close()
                    await asyncio.sleep(20)
                    continue

                log("✓ 成功進入 Foodpanda 訂單看板 (GraphQL 直連通道 200 OK)！開始持續即時監聽新單...")

                consecutive_errors = 0
                loop_ticks = 0
                reload_every_ticks = max(2, int(30 / interval))  # 每約 30 秒於隱藏視窗更新一次 GraphQL 清單
                while True:
                    loop_ticks += 1
                    cur_config = load_config()
                    printed_set = load_printed_set()
                    today_prefix = datetime.now().strftime("%Y-%m-%d")

                    # A. 優先處理 API 捕捉到的即時訂單（必須在 GraphQL 點擊之前執行！如此 deliveries-web 抓到的完整訂單會先寫入 externalId 到 printed_set，徹底杜絕同一筆單被 GraphQL 再建一筆重複的 P-XXXX）
                    if captured_orders:
                        need_human_verification = False
                        to_process = list(captured_orders)
                        captured_orders.clear()
                        for raw_order in to_process:
                            try:
                                # 檢查訂單日期是否為今日（避免歷史7天列表中的舊單重複入帳）
                                raw_created = str(raw_order.get("created_at") or raw_order.get("placed_at") or raw_order.get("order_time") or raw_order.get("timestamp") or raw_order.get("seenAt") or "")
                                order_date_str = today_prefix
                                if "T" in raw_created:
                                    try:
                                        dt_tw = datetime.fromisoformat(raw_created.replace("Z", "+00:00")).astimezone()
                                        order_date_str = dt_tw.strftime("%Y-%m-%d")
                                    except Exception:
                                        order_date_str = raw_created[:10]
                                elif len(raw_created) >= 10:
                                    order_date_str = raw_created[:10]

                                parsed = parse_foodpanda_order_dict(raw_order)
                                oid = parsed["order_id"]
                                ext_id = parsed.get("external_id") or ""
                                disp = parsed["display_id"]
                                num = parsed["order_number"]
                                is_cancelled = parsed.get("is_cancelled", False)
                                raw_state = parsed.get("state", "")

                                # 每次迭代重新讀取最新 printed_set，確保前幾筆剛儲存的 externalId 立即生效
                                printed_set = load_printed_set()
                                is_already_printed = (
                                    (oid and oid in printed_set) or
                                    (ext_id and ext_id in printed_set) or
                                    (ext_id and f"{order_date_str}_{ext_id}" in printed_set) or
                                    (f"{order_date_str}_{disp}" in printed_set) or
                                    (f"{order_date_str}_{num}" in printed_set)
                                )

                                if order_date_str != today_prefix and not is_already_printed:
                                    # 舊日期的歷史訂單，僅補記唯一 order_id 與 external_id 避免誤印
                                    if oid:
                                        save_printed_order(oid)
                                    if ext_id:
                                        save_printed_order(ext_id)
                                    continue

                                if is_cancelled:
                                    update_foodpanda_order_status_in_db(num, "cancelled", raw_state)
                                elif not is_already_printed:
                                    if parsed["items"]:
                                        await process_new_foodpanda_order(parsed, cur_config)
                                        printed_set = load_printed_set()
                                else:
                                    # 已列印之當日單據，持續監控是否有修改餐點、增減品項或金額調整
                                    if order_date_str == today_prefix and parsed.get("items"):
                                        updated = update_existing_foodpanda_order_in_db(parsed, cur_config, raw_state)
                                        if updated and cur_config.get("sound_alert", True):
                                            play_alert_sound()
                            except Exception as parse_err:
                                log(f"解析訂單資料異常: {parse_err}")

                    # A2. 若 GraphQL 清單發現今日仍有尚未同步/列印之訂單，採用「非阻塞時間戳退避 (Non-blocking timestamp backoff)」點開明細，絕不阻塞主迴圈收新單！
                    if pending_graphql_click_ids:
                        MAX_RETRIES = 3
                        now_ts = datetime.now().timestamp()
                        to_click = list(pending_graphql_click_ids)
                        pending_graphql_click_ids.clear()
                        printed_set = load_printed_set()

                        for click_oid in to_click:
                            if click_oid in printed_set or f"{today_prefix}_{click_oid}" in printed_set:
                                _click_retry_counts.pop(click_oid, None)
                                _next_retry_at_map.pop(click_oid, None)
                                _pending_since_map.pop('_pending_since_' + click_oid, None)
                                continue

                            _k = '_pending_since_' + click_oid
                            if _k not in _pending_since_map:
                                _pending_since_map[_k] = datetime.now()

                            # 檢查是否仍在退避冷卻時間內（非阻塞：直接放回隊列等待時間到，不呼叫 sleep 卡死主迴圈）
                            next_allowed_ts = _next_retry_at_map.get(click_oid, 0)
                            if now_ts < next_allowed_ts:
                                if click_oid not in pending_graphql_click_ids:
                                    pending_graphql_click_ids.append(click_oid)
                                continue

                            _rc = _click_retry_counts.get(click_oid, 0)
                            if _rc >= MAX_RETRIES:
                                # 超過重試上限後重置冷卻 5 分鐘，不卡死主迴圈
                                _click_retry_counts[click_oid] = 0
                                _next_retry_at_map[click_oid] = now_ts + 300
                                log(f"  ⚠️ 熊貓訂單 {click_oid} 暫無法點開明細，非阻塞冷卻 5 分鐘後再試（不影響即時新單接收）")
                                continue

                            _click_retry_counts[click_oid] = _rc + 1
                            # 設定下一次重試之非阻塞時間戳（第1次失敗等 30 秒、第2次等 60 秒）
                            _next_retry_at_map[click_oid] = now_ts + (30 if _rc == 0 else 60)

                            # 策略 1 (優先且毫秒級完成): 直接使用攔截到的 GraphQL Headers 在瀏覽器內發送 GetOrderDetails POST 請求，不依賴 UI 點擊也不會被彈窗擋住！
                            s_info = graphql_summary_map.get(click_oid, {})
                            placed_ts = s_info.get("placedTimestamp") or f"{today_prefix}T00:00:00.000Z"
                            gql_fetched = False
                            if graphql_auth_headers.get("authorization"):
                                try:
                                    log(f"  ⚡ 直接透過 GraphQL API 請求今日熊貓訂單明細 [{click_oid}] (嘗試 {_click_retry_counts[click_oid]}/{MAX_RETRIES})...")
                                    gql_payload = {
                                        "operationName": "GetOrderDetails",
                                        "query": GET_ORDER_DETAILS_QUERY,
                                        "variables": {
                                            "params": {
                                                "orderId": click_oid,
                                                "GlobalVendorCode": {
                                                    "globalEntityId": s_info.get("globalEntityId") or "FP_TW",
                                                    "vendorId": s_info.get("vendorId") or "eq3y"
                                                },
                                                "placedTimestamp": placed_ts,
                                                "isBillingDataFlagEnabled": False,
                                                "useRefundStreamIssueSource": False
                                            }
                                        }
                                    }
                                    eval_res = await page.evaluate(
                                        """async ({ headers, payload }) => {
                                            try {
                                                const r = await fetch("https://vm-supergraph.ap.prd.portal.restaurant/graphql", {
                                                    method: "POST",
                                                    headers: { ...headers, "content-type": "application/json" },
                                                    body: JSON.stringify(payload)
                                                });
                                                return r.ok;
                                            } catch (e) {
                                                return false;
                                            }
                                        }""",
                                        {"headers": graphql_auth_headers, "payload": gql_payload}
                                    )
                                    if eval_res:
                                        gql_fetched = True
                                        await asyncio.sleep(1.0)
                                except Exception as gql_err:
                                    log(f"  ⚠️ GraphQL 直連查詢明細異常: {gql_err}")

                            # 策略 2 (備援): 若尚未攔截到 GraphQL Header 或請求未成功，才使用 DOM 點擊
                            if not gql_fetched:
                                try:
                                    loc = page.locator(f"text={click_oid}").first
                                    if await loc.count() > 0:
                                        log(f"  🔎 自動點開今日熊貓訂單明細 [{click_oid}] (嘗試 {_click_retry_counts[click_oid]}/{MAX_RETRIES}) 以進行同步與出單...")
                                        await loc.click(force=True)
                                        await asyncio.sleep(2.5)
                                except Exception:
                                    pass

                    # B. DOM 頁面即時掃描（防 API 變更之雙重保險）
                    try:
                        # 尋找訂單卡片元素
                        order_cards = await page.locator('[data-testid*="order-card"], [class*="orderCard"], [class*="OrderCard"], tr[class*="order"]').all()
                        for card in order_cards:
                            card_text = await card.inner_text()
                            # 提取訂單號 (如 #1234, P-XXXX 等)
                            m = re.search(r"#?([A-Za-z0-9]{4,8})", card_text)
                            if m:
                                code = m.group(1).upper()
                                if f"{today_prefix}_{code}" not in printed_set and f"{today_prefix}_P-{code}" not in printed_set:
                                    # 嘗試點開或解析品項
                                    lines = [ln.strip() for ln in card_text.split("\n") if ln.strip()]
                                    items = []
                                    cust_name = "熊貓 顧客"
                                    for ln in lines:
                                        if "顧客" in ln or "客戶" in ln:
                                            cust_name = ln.replace("顧客", "").replace(":", "").strip()
                                        elif "x" in ln or "份" in ln or "碗" in ln:
                                            items.append({"name": ln, "quantity": 1, "specs": [], "note": "", "price": 0, "totalPrice": 0})

                                    # 嘗試從卡片文字中擷取金額 (例如 NT$ 244 或 $244)
                                    card_total = 0.0
                                    price_match = re.search(r"(?:NT\$|\$)\s*(\d+(?:\.\d+)?)", card_text)
                                    if price_match:
                                        try:
                                            card_total = float(price_match.group(1))
                                        except Exception:
                                            card_total = 0.0

                                    if items:
                                        dom_order = {
                                            "order_id": code,
                                            "display_id": code,
                                            "short_code": code,
                                            "order_number": f"P-{code}",
                                            "customer_name": cust_name,
                                            "created_at": datetime.now().strftime("%Y-%m-%d %H:%M"),
                                            "total_price": card_total,
                                            "items": items,
                                            "note": ""
                                        }
                                        await process_new_foodpanda_order(dom_order, cur_config)
                    except Exception:
                        pass

                    # 等待輪詢間隔
                    await asyncio.sleep(interval)

                    # 僅在達到約 60 秒週期時輕度重新整理，平時保持頁面長連線監聽
                    if loop_ticks % reload_every_ticks == 0:
                        try:
                            await page.reload(wait_until="domcontentloaded", timeout=30000)
                            consecutive_errors = 0
                        except Exception as re_err:
                            consecutive_errors += 1
                            if consecutive_errors >= 3:
                                log(f"連線逾時 ({consecutive_errors} 次)，重置瀏覽器: {re_err}")
                                break

                await context.close()

        except Exception as e:
            log(f"守護服務遇到異常，10 秒後自動重新連線: {e}")
            await asyncio.sleep(10)

if __name__ == "__main__":
    try:
        asyncio.run(run_foodpanda_monitor())
    except KeyboardInterrupt:
        log("服務已由使用者手動停止。")
