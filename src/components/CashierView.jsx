import React, { useState, useEffect, useRef, useMemo } from 'react';
import { supabase } from '../supabaseClient';
import { formatSupabaseOrder } from './CustomerView';
import { menuItems as fallbackMenuItems, luzhouFallbackMenuItems, defaultUpgradeCombos, isComboApplicableToItem } from '../data/menuData';
import ItemModal from './ItemModal';
import ThermalPrintPortal from './ThermalPrintPortal';
import { defaultStoreProfile, defaultReceiptConfig, printThermalReceipt, printDailyClosingReport } from '../utils/printHelpers';
import ModuleCenterModal from './ModuleCenterModal';
import { getActiveModuleSettings, isModuleEnabled } from '../utils/moduleContext';
import { resolveStoreCode, getActiveStoreCode, filterItemsByStore, filterOrdersByStore, prefixNameForStore, stripNameForStore, getStoreStorage, setStoreStorage, getStoreSessionStorage, setStoreSessionStorage, removeStoreSessionStorage, getStoreDisplayName } from '../utils/storeContext';
import { deductInventoryForOrder, processBatchPendingOrders } from '../utils/inventoryDeduction.js';

export default function CashierView({ storeCode: propStoreCode, cashierName, sessionId: propSessionId, onLogout }) {
  const storeCode = resolveStoreCode(propStoreCode || getActiveStoreCode());

  const getTodayLocalDate = () => {
    try {
      return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
    } catch (e) {
      const d = new Date();
      const tzOffset = d.getTimezoneOffset() * 60000;
      return new Date(d.getTime() - tzOffset).toISOString().slice(0, 10);
    }
  };
  const [sessionId] = useState(() => {
    let sid = propSessionId || getStoreSessionStorage('pos_session_id', storeCode);
    if (!sid) {
      sid = `${cashierName}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      setStoreSessionStorage('pos_session_id', sid, storeCode);
    }
    return sid;
  });
  
  const [isSessionRegistered, setIsSessionRegistered] = useState(false);

  const systemStartTime = useRef(Date.now());
  const locallyPrintedOrders = useRef(new Set());
  const knownAlertedOrderIds = useRef(new Set());
  const isInitialOrdersLoaded = useRef(false);
  const [menuItems, setMenuItems] = useState(() => {
    try {
      const saved = localStorage.getItem(`${storeCode}_restaurant_menu_items`);
      if (saved) {
        let parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          if (storeCode === 'luzhou' || storeCode === 'luzhou7') {
            parsed = parsed.filter(i => !i.name?.includes('麵線') && !i.name?.includes('沙士') && !i.name?.includes('氣泡飲') && i.category !== 'mee-sua' && !([146, 147, 148, 149, 150, 151, 152, 153, 154, 155].includes(Number(i.id))));
          }
          if (parsed.length > 0) return parsed;
        }
      }
    } catch (e) {}
    if (storeCode === 'luzhou' || storeCode === 'luzhou7') return luzhouFallbackMenuItems;
    return storeCode === 'dragon' ? fallbackMenuItems : [];
  });
  const [categories, setCategories] = useState(() => {
    if (storeCode === 'luzhou' || storeCode === 'luzhou7') {
      return [{ id: 'specialties', name: '精選推薦', icon: '🔥' }];
    }
    return [
      { id: 'mee-sua', name: '招牌麵線', icon: '🍜' },
      { id: 'specialties', name: '特色產品', icon: '🔥' }
    ];
  });
  const [activeCategory, setActiveCategory] = useState(() => {
    if (storeCode === 'luzhou' || storeCode === 'luzhou7') {
      return 'specialties';
    }
    return 'mee-sua';
  });
  const [cart, setCart] = useState([]);

  // Inventory & Watched Items Restock Warning
  const [inventory, setInventory] = useState([]);
  const [showStockAlertModal, setShowStockAlertModal] = useState(false);

  useEffect(() => {
    let lastInvJson = '';
    const fetchInventory = async () => {
      try {
        const invKey = prefixNameForStore('SYSTEM_SETTING_INVENTORY', storeCode);
        let { data } = await supabase.from('menu_items').select('id, description').eq('name', invKey);
        if ((!data || data.length === 0) && storeCode !== 'dragon') {
          const fallbackRes = await supabase.from('menu_items').select('id, description').eq('name', 'SYSTEM_SETTING_INVENTORY');
          data = fallbackRes.data;
        }
        if (data && data.length > 0 && data[0].description) {
          if (data[0].description !== lastInvJson) {
            lastInvJson = data[0].description;
            const parsed = JSON.parse(data[0].description);
            if (Array.isArray(parsed)) {
              setInventory(parsed);
            }
          }
        }
      } catch (err) {
        console.error("Failed to load inventory in CashierView:", err);
      }
    };
    fetchInventory();

    const invKey = prefixNameForStore('SYSTEM_SETTING_INVENTORY', storeCode);
    const channel = supabase.channel(`pos-inventory-realtime-${storeCode}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'menu_items', filter: `name=eq.${invKey}` }, (payload) => {
        if (payload?.new?.description) {
          if (payload.new.description !== lastInvJson) {
            lastInvJson = payload.new.description;
            try {
              const parsed = JSON.parse(payload.new.description);
              if (Array.isArray(parsed)) setInventory(parsed);
            } catch (e) {}
          }
        }
      })
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [storeCode]);

  const watchedLowStockItems = inventory.filter(item => {
    const isWatched = item.isWatched !== false;
    return isWatched && (Number(item.qty) <= Number(item.minStock));
  });

  // Single-Device Active Session Heartbeat & In-UI Kickout Overlay
  const [kickoutState, setKickoutState] = useState({ isKickedOut: false, user: '' });
  const isKickedOutRef = useRef(false);

  useEffect(() => {
    if (!sessionId) return;
    const sessionKey = prefixNameForStore('SYSTEM_SETTING_ACTIVE_POS_SESSION', storeCode);
    isKickedOutRef.current = false;

    const handleDeviceKickout = (otherUser) => {
      if (isKickedOutRef.current) return;
      isKickedOutRef.current = true;
      try {
        removeStoreSessionStorage('pos_session_id', storeCode);
      } catch (e) {}
      setKickoutState({ isKickedOut: true, user: otherUser || '其他人員' });
    };

    let cachedSessionRowId = null;
    const mountTime = Date.now();
    const claimOrCheckHeartbeat = async (isInitialClaim = false) => {
      if (isKickedOutRef.current) return;
      try {
        const { data } = await supabase.from('menu_items').select('id, description').eq('name', sessionKey);
        if (data && data.length > 0) {
          cachedSessionRowId = data[0].id;
          // 首次掛載代表剛通過密碼登入，直接宣告接管本機連線；後續心跳才檢查是否被更新的裝置取代
          if (!isInitialClaim && data[0].description) {
            const cloudSession = JSON.parse(data[0].description);
            if (
              cloudSession &&
              cloudSession.sessionId &&
              cloudSession.sessionId !== sessionId &&
              Number(cloudSession.lastActive || 0) > mountTime &&
              (Date.now() - Number(cloudSession.lastActive || 0) <= 360000)
            ) {
              handleDeviceKickout(cloudSession.user);
              return;
            }
          }
        }

        if (!isKickedOutRef.current) {
          const sessionPayload = { user: cashierName, sessionId, lastActive: Date.now() };
          if (cachedSessionRowId) {
            await supabase
              .from('menu_items')
              .update({ description: JSON.stringify(sessionPayload) })
              .eq('id', cachedSessionRowId);
          } else {
            const { data: inserted } = await supabase
              .from('menu_items')
              .insert([{ name: sessionKey, price: 0, category: 'settings', description: JSON.stringify(sessionPayload) }])
              .select('id');
            if (inserted && inserted.length > 0) cachedSessionRowId = inserted[0].id;
          }
        }
      } catch (err) {
        console.warn("Heartbeat error:", err);
      }
    };

    claimOrCheckHeartbeat(true);
    // 降低心跳頻率至每 3 分鐘一次，避免頻繁寫入 menu_items 浪費 Supabase 免費額度
    const interval = setInterval(() => claimOrCheckHeartbeat(false), 180000);

    const channel = supabase.channel(`pos-active-session-${storeCode}-${Date.now()}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'menu_items', filter: `name=eq.${sessionKey}` }, (payload) => {
        if (isKickedOutRef.current) return;
        if (payload.new && payload.new.description) {
          try {
            const cloudSession = JSON.parse(payload.new.description);
            if (
              cloudSession &&
              cloudSession.sessionId &&
              cloudSession.sessionId !== sessionId &&
              Number(cloudSession.lastActive || 0) > mountTime &&
              (Date.now() - Number(cloudSession.lastActive || 0) <= 30000)
            ) {
              handleDeviceKickout(cloudSession.user);
            }
          } catch (e) {}
        }
      })
      .subscribe();

    return () => {
      isKickedOutRef.current = true;
      clearInterval(interval);
      supabase.removeChannel(channel);
    };
  }, [sessionId, cashierName, storeCode]);
  
  // Checkout details
  const [orderType, setOrderType] = useState('dine-in'); // Default to counter takeout
  const [posDefaultOrderType, setPosDefaultOrderType] = useState('dine-in');
  const [posPaymentMethods, setPosPaymentMethods] = useState(['現金', '信用卡', 'LINE Pay']);
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState('現金');
  
  const [orderHistoryFilter, setOrderHistoryFilter] = useState('all'); // 'all', 'dine-in', 'takeout', 'uber', 'foodpanda'

  const isCash = orderType !== 'uber' && orderType !== 'ubereats' && orderType !== 'foodpanda' && orderType !== 'panda' && selectedPaymentMethod && (
    selectedPaymentMethod === '現金' ||
    selectedPaymentMethod.includes('現金') ||
    selectedPaymentMethod.toLowerCase().includes('cash')
  );
  
  const [tableNumber, setTableNumber] = useState(null);
  const [custName, setCustName] = useState('');
  const [remarks, setRemarks] = useState('');
  const [paymentNote, setPaymentNote] = useState(''); // 電子支付末5碼/註記
  
  // Cash Register Calculations
  const [cashReceived, setCashReceived] = useState('');
  const [changeAmount, setChangeAmount] = useState(0);
  const [isCheckoutModalOpen, setIsCheckoutModalOpen] = useState(false);

  // Success view details
  const [viewState, setViewState] = useState('pos'); // 'pos' or 'success'
  const [latestOrder, setLatestOrder] = useState(null);
  const [printPayload, setPrintPayload] = useState(null);
  const [isSubmittingOrder, setIsSubmittingOrder] = useState(false);

  // Modal active item & Cart Editing
  const [activeItemForModal, setActiveItemForModal] = useState(null);
  const [editingCartItem, setEditingCartItem] = useState(null);

  // POS Order Editing States
  const [editingPosOrder, setEditingPosOrder] = useState(null);
  const [editOrderType, setEditOrderType] = useState('dine-in');
  const [editOrderTable, setEditOrderTable] = useState('');
  const [editOrderCust, setEditOrderCust] = useState('');
  const [editOrderRemarks, setEditOrderRemarks] = useState('');
  const [editOrderTotal, setEditOrderTotal] = useState('');
  const [editOrderItems, setEditOrderItems] = useState([]);
  const [editOrderPayment, setEditOrderPayment] = useState('');

  // Discount states
  const [discountType, setDiscountType] = useState('none'); // 'none', 'percent', 'amount'
  const [discountValue, setDiscountValue] = useState(0);

  // Search state
  const [searchQuery, setSearchQuery] = useState('');

  // Store Open / Daily Opening Status
  const [storeOpenStatus, setStoreOpenStatus] = useState(() => {
    try {
      const saved = localStorage.getItem(`${storeCode}_store_open_status`);
      if (saved) return JSON.parse(saved);
    } catch (e) {}
    return null;
  });
  const isStoreOpenToday = Boolean(storeOpenStatus && (storeOpenStatus.is_open === true || storeOpenStatus.isOpen === true));

  // Auto-Open Configuration
  const [autoOpenConfig, setAutoOpenConfig] = useState(() => {
    try {
      const cached = localStorage.getItem(`${storeCode}_auto_open_config`);
      return cached ? JSON.parse(cached) : { enabled: true, openTime: '07:00', daysOfWeek: [0, 2, 3, 4, 5, 6] };
    } catch (e) {
      return { enabled: true, openTime: '07:00', daysOfWeek: [0, 2, 3, 4, 5, 6] };
    }
  });

  // Closed Dates for Locking
  const [closedDates, setClosedDates] = useState([]);
  // Daily Opening Prompt Modal State
  // ⚖️ Weight & Unit Pricing Configuration (水果生鮮/秤重/計價客製化)
  const [weightConfig, setWeightConfig] = useState(() => {
    try {
      const saved = localStorage.getItem('pos_weight_config');
      return saved ? JSON.parse(saved) : {
        weightUnit: '斤',
        quickWeightPresets: [0.5, 1, 1.5, 2, 3, 5],
        defaultTare: 0.0,
        roundingMode: 'round' // 'round', 'floor', 'floor5', 'none'
      };
    } catch (e) {
      return { weightUnit: '斤', quickWeightPresets: [0.5, 1, 1.5, 2, 3, 5], defaultTare: 0.0, roundingMode: 'round' };
    }
  });
  const [showWeightPromptModal, setShowWeightPromptModal] = useState(false);
  const [activeWeightItem, setActiveWeightItem] = useState(null);
  const [inputGrossWeight, setInputGrossWeight] = useState('');
  const [inputTareWeight, setInputTareWeight] = useState('0');
  const [weightDiscount, setWeightDiscount] = useState(0);
  const [weightItemNotes, setWeightItemNotes] = useState('');
  const [quickPresetsEditStr, setQuickPresetsEditStr] = useState('0.5, 1, 1.5, 2, 3, 5');

  const [showDailyOpenPromptModal, setShowDailyOpenPromptModal] = useState(false);
  const [showModuleCenterModal, setShowModuleCenterModal] = useState(false);
  const [showUberModal, setShowUberModal] = useState(false);
  const [activeModules, setActiveModules] = useState(() => getActiveModuleSettings());

  const handleCopyText = (text, label) => {
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(() => {
        alert(`已複製${label}：${text}`);
      }).catch(() => {
        prompt(`請手動複製${label}：`, text);
      });
    } else {
      prompt(`請手動複製${label}：`, text);
    }
  };

  // Barcode / SKU quick input state
  const [quickSkuInput, setQuickSkuInput] = useState('');
  const hasPromptedDailyOpenRef = useRef(false);

  useEffect(() => {
    const onModulesChanged = (e) => {
      if (e.detail) setActiveModules(e.detail);
    };
    window.addEventListener('app-modules-updated', onModulesChanged);
    return () => window.removeEventListener('app-modules-updated', onModulesChanged);
  }, []);

  useEffect(() => {
    if (!hasPromptedDailyOpenRef.current) {
      hasPromptedDailyOpenRef.current = true;
      const todayStr = getTodayLocalDate();
      const isOpen = Boolean(storeOpenStatus && (storeOpenStatus.is_open === true || storeOpenStatus.isOpen === true) && storeOpenStatus.open_date === todayStr);
      const isClosedToday = Boolean(
        storeOpenStatus &&
        (storeOpenStatus.is_open === false || storeOpenStatus.isOpen === false) &&
        (storeOpenStatus.close_date === todayStr || storeOpenStatus.closed_at?.startsWith(todayStr))
      );

      // 只要啟用自動開店且今日尚未手動關帳，登入開啟 POS 即自動開店（不因提早於 07:00 前到店或競態載入而失效）
      const isAutoOpenEligible = Boolean(autoOpenConfig?.enabled !== false && !isClosedToday);

      if (!isOpen) {
        if (isAutoOpenEligible) {
          const newStatus = {
            is_open: true,
            open_date: todayStr,
            opened_at: new Date().toISOString(),
            opened_by: 'POS 開啟自動開店'
          };
          setStoreOpenStatus(newStatus);
          setShowDailyOpenPromptModal(false);
          try { localStorage.setItem(`${storeCode}_store_open_status`, JSON.stringify(newStatus)); } catch (e) {}

          // Unlock today from closedDates if present
          if (closedDates.includes(todayStr)) {
            const updatedClosed = closedDates.filter(d => d !== todayStr);
            setClosedDates(updatedClosed);
            try { localStorage.setItem(`${storeCode}_restaurant_closed_dates`, JSON.stringify(updatedClosed)); } catch (e) {}
            const closedKey = prefixNameForStore('SYSTEM_SETTING_CLOSED_DATES', storeCode);
            supabase.from('menu_items').select('id').eq('name', closedKey).then(({ data: clExist }) => {
              if (clExist && clExist.length > 0) {
                supabase.from('menu_items').update({ description: JSON.stringify(updatedClosed) }).eq('id', clExist[0].id).then(() => {});
              }
            });
          }

          const openStatusKey = prefixNameForStore('SYSTEM_SETTING_STORE_OPEN_STATUS', storeCode);
          supabase.from('menu_items').select('id, description').eq('name', openStatusKey).then(({ data: exist }) => {
            if (exist && exist.length > 0) {
              supabase.from('menu_items').update({ description: JSON.stringify(newStatus) }).eq('id', exist[0].id).then(() => {});
            } else {
              supabase.from('menu_items').insert([{ name: openStatusKey, price: 0, category: 'settings', description: JSON.stringify(newStatus) }]).then(() => {});
            }
          });
        } else if (!isClosedToday) {
          setShowDailyOpenPromptModal(true);
        }
      }
    }
  }, [storeOpenStatus, autoOpenConfig]);


  // Orders state and printing integration
  const [orders, setOrders] = useState([]);
  const [storeProfile, setStoreProfile] = useState(defaultStoreProfile);
  const [storeName, setStoreName] = useState(() => {
    try {
      const cached = localStorage.getItem(`${storeCode}_store_name`);
      if (cached) return cached;
    } catch (e) {}
    return getStoreDisplayName(storeCode);
  });
  const [adminPin, setAdminPin] = useState('8888');
  const [posPaperWidth, setPosPaperWidth] = useState(() => {
    return localStorage.getItem('pos_paper_width') || '58mm';
  });
  const [receiptConfig, setReceiptConfig] = useState(() => ({
    ...defaultReceiptConfig,
    paperWidth: (typeof localStorage !== 'undefined' && localStorage.getItem('pos_paper_width')) || '58mm'
  }));
  const [upgradeCombos, setUpgradeCombos] = useState(defaultUpgradeCombos);
  
  const [isAutoPrintEnabled, setIsAutoPrintEnabled] = useState(() => {
    const saved = localStorage.getItem('is_auto_print_enabled');
    return saved !== null ? saved === 'true' : true; // 預設開啟新單自動出單
  });
  const isAutoPrintEnabledRef = useRef(isAutoPrintEnabled);
  useEffect(() => {
    isAutoPrintEnabledRef.current = isAutoPrintEnabled;
  }, [isAutoPrintEnabled]);

  // Live incoming new order alert toast state
  const [newOrderAlert, setNewOrderAlert] = useState(null);
  const newOrderAlertTimeoutRef = useRef(null);
  const audioContextRef = useRef(null);

  const getAudioContext = () => {
    if (typeof window === 'undefined') return null;
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return null;
    if (!audioContextRef.current) {
      audioContextRef.current = new AudioContextClass();
    }
    if (audioContextRef.current.state === 'suspended') {
      audioContextRef.current.resume().catch(() => {});
    }
    return audioContextRef.current;
  };

  // Browser Autoplay Policy: Listen for user interaction to unlock audio
  useEffect(() => {
    const unlockAudio = () => {
      const ctx = getAudioContext();
      if (ctx && ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
    };
    window.addEventListener('click', unlockAudio, { passive: true });
    window.addEventListener('touchstart', unlockAudio, { passive: true });
    window.addEventListener('keydown', unlockAudio, { passive: true });
    return () => {
      window.removeEventListener('click', unlockAudio);
      window.removeEventListener('touchstart', unlockAudio);
      window.removeEventListener('keydown', unlockAudio);
    };
  }, []);

  const [printKitchenTicket, setPrintKitchenTicket] = useState(() => {
    const saved = localStorage.getItem('pos_print_kitchen_ticket');
    return saved !== null ? saved === 'true' : true;
  });

  const [posUiScale, setPosUiScale] = useState(() => localStorage.getItem('pos_ui_scale') || 'compact');
  const [showPosSettingsModal, setShowPosSettingsModal] = useState(false);
  const [showSystemSettingsMenu, setShowSystemSettingsMenu] = useState(false);
  const settingsMenuRef = useRef(null);
  const [isPrintBlocked, setIsPrintBlocked] = useState(false);
  
  // Shift Handover (X-Report) States
  const [showShiftHandoverModal, setShowShiftHandoverModal] = useState(false);
  const [isManagingSoldOut, setIsManagingSoldOut] = useState(false);

  // Close System Settings dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (settingsMenuRef.current && !settingsMenuRef.current.contains(e.target)) {
        setShowSystemSettingsMenu(false);
      }
    };
    if (showSystemSettingsMenu) {
      document.addEventListener('mousedown', handleClickOutside);
      document.addEventListener('touchstart', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
    };
  }, [showSystemSettingsMenu]);

  // Offline Queue Resilience
  const [isOnline, setIsOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
  const [offlineQueue, setOfflineQueue] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem(`offline_orders_queue`) || '[]');
    } catch {
      return [];
    }
  });

  // Voice Announcement (TTS) and chime alert state
  const [isVoiceAnnounceEnabled, setIsVoiceAnnounceEnabled] = useState(() => {
    return localStorage.getItem('is_voice_announce_enabled') !== 'false';
  });
  const isVoiceAnnounceEnabledRef = useRef(isVoiceAnnounceEnabled);
  useEffect(() => {
    isVoiceAnnounceEnabledRef.current = isVoiceAnnounceEnabled;
  }, [isVoiceAnnounceEnabled]);

  // 🛎️ Synthesize loud, pleasant, high-contrast double Ding-Dong restaurant chime
  const triggerChime = () => {
    if (!isVoiceAnnounceEnabledRef.current) return; // 依設定：靜音時完全不發出叮咚鈴聲
    try {
      const ctx = getAudioContext();
      if (!ctx) return;
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      const now = ctx.currentTime;

      const playBellTone = (freq, startTime, duration = 0.45, peakGain = 0.5) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, startTime);

        // Harmonic overtone for natural metallic shimmer
        const oscHarmonic = ctx.createOscillator();
        const gainHarmonic = ctx.createGain();
        oscHarmonic.type = 'triangle';
        oscHarmonic.frequency.setValueAtTime(freq * 2.02, startTime);

        gain.gain.setValueAtTime(0, startTime);
        gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.001, startTime + duration);

        gainHarmonic.gain.setValueAtTime(0, startTime);
        gainHarmonic.gain.linearRampToValueAtTime(peakGain * 0.3, startTime + 0.015);
        gainHarmonic.gain.exponentialRampToValueAtTime(0.001, startTime + duration * 0.7);

        osc.connect(gain);
        gain.connect(ctx.destination);
        oscHarmonic.connect(gainHarmonic);
        gainHarmonic.connect(ctx.destination);

        osc.start(startTime);
        osc.stop(startTime + duration);
        oscHarmonic.start(startTime);
        oscHarmonic.stop(startTime + duration);
      };

      // 1st Ding-Dong: G5 (784Hz) -> C6 (1046.5Hz)
      playBellTone(784, now + 0.0, 0.35, 0.65);
      playBellTone(1046.5, now + 0.16, 0.45, 0.75);

      // 2nd Ding-Dong (after 0.38s): G5 (784Hz) -> E6 (1318.5Hz)
      playBellTone(784, now + 0.42, 0.35, 0.65);
      playBellTone(1318.5, now + 0.58, 0.55, 0.8);
    } catch (e) {
      console.warn("Notification audio failed:", e);
    }
  };

  // Pre-fetch Web Speech voices
  useEffect(() => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.getVoices();
      if (window.speechSynthesis.onvoiceschanged !== undefined) {
        window.speechSynthesis.onvoiceschanged = () => {
          window.speechSynthesis.getVoices();
        };
      }
    }
  }, []);

  // Format order into natural Chinese speech (重複3次)
  const generateOrderSpeechText = (order) => {
    if (!order) return '';

    const isUber = order.type === 'uber' || order.type === 'ubereats' || order.paymentMethod === 'ubereats' || String(order.serialNum || order.order_number || '').startsWith('U-');
    const isPanda = order.type === 'foodpanda' || order.type === 'panda' || order.paymentMethod === 'foodpanda' || String(order.serialNum || order.order_number || '').startsWith('P-');
    const isDelivery = order.type === 'delivery' || String(order.serialNum || order.order_number || '').startsWith('D-');
    const isDineIn = order.type === 'dine-in' || order.table_number || order.tableName;

    let basePhrase = '';
    if (isUber) {
      basePhrase = '收到新 Uber Eats 外送訂單！請查看。';
    } else if (isPanda) {
      basePhrase = '收到新熊貓外送訂單！請查看。';
    } else if (isDelivery) {
      basePhrase = '收到新 Lalamove 外送訂單！請查看。';
    } else if (isDineIn) {
      const tableStr = order.table_number || order.tableName ? `${order.table_number || order.tableName}號桌` : '';
      basePhrase = `收到新線上掃碼內用訂單${tableStr ? `，${tableStr}` : ''}！請查看。`;
    } else {
      basePhrase = '收到新線上外帶自取訂單！請查看。';
    }

    return `${basePhrase} ${basePhrase} ${basePhrase}`;
  };

  // Trigger TTS voice announcement
  const speakOrderAnnouncement = (order) => {
    if (!isVoiceAnnounceEnabledRef.current) return;
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      console.warn("Speech synthesis is not supported in this browser.");
      return;
    }

    const text = generateOrderSpeechText(order);
    if (!text) return;

    try {
      window.speechSynthesis.cancel(); // Stop previous voice to avoid queue backup

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'zh-TW';
      utterance.rate = 1.0; // Clear natural speed
      utterance.pitch = 1.0;
      utterance.volume = 1.0;

      const voices = window.speechSynthesis.getVoices();
      const twVoice = voices.find(v => v.lang === 'zh-TW' || v.lang.includes('zh-TW') || v.name.includes('Taiwan') || v.name.includes('Traditional')) ||
                    voices.find(v => v.lang.startsWith('zh'));
      if (twVoice) {
        utterance.voice = twVoice;
      }

      // Delay speech slightly (800ms) so it plays right as the chime finishes
      setTimeout(() => {
        try {
          window.speechSynthesis.speak(utterance);
        } catch (e) {}
      }, 800);
    } catch (e) {
      console.error("Speech announcement error:", e);
    }
  };

  // 現場人員按下確定鍵，停止語音、保證出單並關閉確認彈窗
  const handleAcknowledgeOrderAlert = (shouldPrint = true) => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch (e) {}
    }
    if (newOrderAlertTimeoutRef.current) {
      clearTimeout(newOrderAlertTimeoutRef.current);
    }
    const currentAlert = newOrderAlert;
    if (currentAlert && shouldPrint) {
      printReceipt(currentAlert);
    }
    setNewOrderAlert(null);
  };

  // Test Voice Function for POS Cashier
  const testVoiceAnnouncement = () => {
    triggerChime();
    const sampleOrder = {
      type: 'takeout',
      source: 'customer',
      serialNum: 'O-088',
      customerName: '陳小姐',
      customerPhone: '0912345678',
      pickupTime: '12:30',
      total: 185,
      items: [
        { name: '招牌大腸麵線 (大)', quantity: 2, specs: '小辣, 香菜多', price: 75 },
        { name: '綜合手工麵線 (小)', quantity: 1, specs: '烏醋多', price: 35 }
      ],
      remarks: '外帶需要環保餐具，辣椒另外包'
    };
    speakOrderAnnouncement(sampleOrder);
    setNewOrderAlert(sampleOrder);
  };

  // Native Portal Thermal Print Handler (Zero Popups, Full Continuous Paper Roll)
  const printReceipt = (order) => {
    if (!order) return;
    setPrintPayload({
      type: 'receipt',
      order,
      storeProfile: {
        ...storeProfile,
        storeName: storeName || storeProfile.storeName
      },
      receiptConfig: {
        ...receiptConfig,
        paperWidth: posPaperWidth,
        printKitchenTicket: printKitchenTicket
      },
      timestamp: Date.now()
    });
  };

  // 計算今日尚未出單（未列印）之訂單清單 (供頂部出單機狀態與補印使用)
  const unprintedOrdersList = useMemo(() => {
    const todayStr = getTodayLocalDate();
    return orders.filter(o => {
      const orderDate = (o.created_at || o.createdAt || '').slice(0, 10);
      if (orderDate && orderDate !== todayStr) return false;
      if (o.type === 'test' || o.is_test === true || o.isTest === true || o.items?.is_test === true || String(o.serialNum || o.order_number || '').startsWith('TEST-') || String(o.serialNum || o.order_number || '').startsWith('TEST')) return false;
      if (o.status === 'cancelled') return false;
      let itemsData = o.rawItemsObj || o.items;
      if (typeof itemsData === 'string') {
        try { itemsData = JSON.parse(itemsData); } catch (e) { itemsData = {}; }
      }
      if (Array.isArray(itemsData)) {
        return !o.is_printed && !o.isPrinted;
      }
      return !itemsData || !itemsData.is_printed;
    });
  }, [orders]);

  // 一鍵依序補印未列印單據
  const [isReprinting, setIsReprinting] = useState(false);
  const handleBatchReprintUnprinted = async () => {
    if (unprintedOrdersList.length === 0) {
      alert("今日目前沒有未出單之訂單！");
      return;
    }
    const count = unprintedOrdersList.length;
    const confirmPrint = window.confirm(`即將依序補印今日 ${count} 筆未出單之單據，確定開始列印嗎？`);
    if (!confirmPrint) return;

    setIsReprinting(true);
    try {
      for (let i = 0; i < unprintedOrdersList.length; i++) {
        const orderObj = unprintedOrdersList[i];
        // orders 狀態已是格式化後的訂單物件，直接列印即可；寫回雲端必須使用原始 rawItemsObj，嚴禁對陣列做展開 (...array)！
        printReceipt(orderObj);

        // 標記雲端為已列印（保留完整 rawItemsObj 結構，絕不展開陣列覆蓋 cart）
        try {
          let baseItemsObj = orderObj.rawItemsObj;
          if (typeof baseItemsObj === 'string') {
            try { baseItemsObj = JSON.parse(baseItemsObj); } catch (e) { baseItemsObj = null; }
          }
          let updatedItems;
          if (baseItemsObj && typeof baseItemsObj === 'object' && !Array.isArray(baseItemsObj)) {
            updatedItems = { ...baseItemsObj, is_printed: true };
          } else {
            const cartArr = Array.isArray(orderObj.items) ? orderObj.items : (Array.isArray(baseItemsObj) ? baseItemsObj : []);
            updatedItems = {
              cart: cartArr,
              source: orderObj.source || 'pos',
              customerName: orderObj.customerName || '',
              paymentMethod: orderObj.paymentMethod || 'cash',
              storeCode: storeCode || 'dragon',
              store_code: storeCode || 'dragon',
              is_printed: true
            };
          }
          await supabase.from('orders').update({ items: updatedItems }).eq('id', orderObj.id);
        } catch (e) {
          console.warn("更新補印狀態失敗:", e);
        }

        if (i < unprintedOrdersList.length - 1) {
          await new Promise(r => setTimeout(r, 1200)); // 避免印表機塞車
        }
      }
      await fetchOrders();
      alert(`✅ 已完成 ${count} 筆單據補印！`);
    } catch (err) {
      alert("補印過程發生錯誤: " + err.message);
    } finally {
      setIsReprinting(false);
    }
  };

  // 測試列印 (吐出測試單以驗證出單機硬體、紙捲與連線)
  const handleTestPrint = () => {
    const testOrder = {
      serialNum: 'TEST-001',
      order_number: 'TEST-001',
      type: 'test',
      is_test: true,
      customerName: '出單機連線測試',
      total: 0,
      createdAt: new Date().toISOString(),
      items: [
        {
          name: '出單機連線測試 (OK)',
          quantity: 1,
          price: 0,
          totalPrice: 0,
          specs: ['58mm/80mm 熱感應測試'],
          note: '龍城麵線 POS 系統'
        }
      ]
    };
    printReceipt(testOrder);
  };

  // Daily Closing Report Printout Handler
  const handlePrintDailyClosing = () => {
    const todayStr = getTodayLocalDate();
    const isTestOrder = (o) => (
      o.type === 'test' || o.is_test === true || o.isTest === true || o.items?.is_test === true || String(o.serialNum || o.order_number || '').startsWith('TEST-') || String(o.serialNum || o.order_number || '').startsWith('TEST')
    );
    const todayOrders = orders.filter(o => (o.status === 'completed' || o.status === 'received') && !isTestOrder(o));
    const totalRev = todayOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);

    const isUberOrder = (o) => (
      o.type === 'uber' || o.type === 'ubereats' || o.paymentMethod === 'ubereats' || String(o.serialNum || o.order_number || '').startsWith('U-')
    );
    const isPandaOrder = (o) => (
      o.type === 'foodpanda' || o.type === 'panda' || o.paymentMethod === 'foodpanda' || String(o.serialNum || o.order_number || '').startsWith('P-')
    );
    const isDelivery = (o) => isUberOrder(o) || isPandaOrder(o);

    let cashRev = 0;
    let linePayRev = 0;
    let linePayCount = 0;
    let twqrRev = 0;
    let twqrCount = 0;
    let otherOnlineRev = 0;
    let otherOnlineCount = 0;
    let uberRev = 0;
    let uberCount = 0;
    let pandaRev = 0;
    let pandaCount = 0;

    todayOrders.forEach(o => {
      const amt = Number(o.total) || 0;
      if (isUberOrder(o)) {
        uberRev += amt;
        uberCount += 1;
        return;
      }
      if (isPandaOrder(o)) {
        pandaRev += amt;
        pandaCount += 1;
        return;
      }
      const pm = String(o.paymentMethod || '').toLowerCase().trim();
      if (pm === 'linepay' || pm === 'line pay' || pm === 'line_pay') {
        linePayRev += amt;
        linePayCount += 1;
      } else if (pm === 'twqr' || pm === 'twqr_transfer' || pm.includes('twqr') || pm.includes('台灣 pay') || pm.includes('taiwan pay') || pm === '轉帳') {
        twqrRev += amt;
        twqrCount += 1;
      } else if (pm === 'card' || pm === 'credit' || pm === '信用卡' || pm === 'online' || pm === '線上付' || pm === '線上點餐' || pm === 'jkopay' || pm === '街口支付' || pm === '悠遊卡') {
        otherOnlineRev += amt;
        otherOnlineCount += 1;
      } else {
        // Physical cash in drawer
        cashRev += amt;
      }
    });

    const nonCashTotal = linePayRev + twqrRev + otherOnlineRev + uberRev + pandaRev;
    const dineInCount = todayOrders.filter(o => o.type === 'dine-in' && !isDelivery(o)).length;
    const takeoutCount = todayOrders.filter(o => o.type !== 'dine-in' && !isDelivery(o)).length;
    const avgOrderVal = todayOrders.length > 0 ? Math.round(totalRev / todayOrders.length) : 0;

    const itemCounts = {};
    todayOrders.forEach(o => {
      (o.items || []).forEach(item => {
        const q = Number(item.quantity) || 1;
        const specs = Array.isArray(item.specs) ? item.specs : (typeof item.specs === 'string' ? [item.specs] : []);
        const upgradeStr = JSON.stringify(item.upgradeCombo || '') + ' ' + specs.join(' ');
        const rawName = String(item.name || '').trim();

        // 🔄 統一所有肉包（單點肉包、量販包10顆、套餐升級大肉包、外送套餐肉包）合併為「肉包」以顆數統計
        const isStandaloneBun = (rawName.includes('肉包') || rawName.includes('包子')) && !rawName.includes('麵線') && !rawName.includes('+');
        if (isStandaloneBun) {
          const isBulkPack = rawName.includes('量販') || rawName.includes('10顆') || rawName.includes('10入');
          const bunPieces = isBulkPack ? (q * 10) : ((rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('兩顆')) ? q * 2 : q);
          itemCounts['肉包'] = (itemCounts['肉包'] || 0) + bunPieces;
          return;
        }

        itemCounts[item.name] = (itemCounts[item.name] || 0) + q;

        if (!rawName.includes('肉包') && !rawName.includes('包子')) {
          if (upgradeStr.includes('肉包') || upgradeStr.includes('包子')) {
            const bunMultiplier = (upgradeStr.includes('2顆') || upgradeStr.includes('(2顆)') || upgradeStr.includes('2入') || upgradeStr.includes('兩顆') || upgradeStr.includes('大肉包 2顆') || upgradeStr.includes('大肉包(2顆)')) ? 2 : 1;
            itemCounts['肉包'] = (itemCounts['肉包'] || 0) + (q * bunMultiplier);
          }
        } else if (rawName.includes('+') && (rawName.includes('肉包') || rawName.includes('包子'))) {
          const bunMultiplier = (rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('(2顆)')) ? 2 : 1;
          itemCounts['肉包'] = (itemCounts['肉包'] || 0) + (q * bunMultiplier);
        }
      });
    });
    const topItems = Object.entries(itemCounts).sort((a, b) => b[1] - a[1]);

    const dailyData = {
      date: todayStr,
      cashier: cashierName || '店長 (Admin)',
      totalRevenue: totalRev,
      cashRevenue: cashRev,
      nonCashTotal: nonCashTotal,
      linePayRevenue: linePayRev,
      linePayCount,
      twqrRevenue: twqrRev,
      twqrCount,
      otherOnlineRevenue: otherOnlineRev,
      otherOnlineCount,
      onlineRevenue: linePayRev + twqrRev + otherOnlineRev,
      uberRevenue: uberRev,
      uberCount,
      pandaRevenue: pandaRev,
      pandaCount,
      totalOrders: todayOrders.length,
      dineInCount,
      takeoutCount,
      avgOrderValue: avgOrderVal,
      topItems
    };

    setPrintPayload({
      type: 'daily',
      data: dailyData,
      storeProfile: {
        ...storeProfile,
        storeName: storeName || storeProfile.storeName
      },
      receiptConfig,
      timestamp: Date.now()
    });
  };

  useEffect(() => {
    const handleStorageChange = (e) => {
      setClosedDates(JSON.parse(localStorage.getItem('restaurant_closed_dates') || '[]'));
      if (e && (e.key === 'pos_order_deleted_sync' || e.key === 'restaurant_orders')) {
        fetchOrders();
      }
    };
    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, []);

  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        fetchClosedDatesFromCloud();
        fetchOrders();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
  }, []);

  // Offline Queue Auto-Flusher
  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      flushOfflineOrders();
    };
    const handleOffline = () => {
      setIsOnline(false);
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [storeCode]);

  const flushOfflineOrders = async () => {
    try {
      const saved = JSON.parse(localStorage.getItem(`offline_orders_queue`) || '[]');
      if (saved && saved.length > 0) {
        for (const offlineOrder of saved) {
          const { error } = await supabase.from('orders').insert([offlineOrder]);
          if (!error) {
            console.log("Uploaded offline order to Supabase:", offlineOrder.order_number);
          }
        }
        localStorage.removeItem(`offline_orders_queue`);
        setOfflineQueue([]);
        triggerChime();
        fetchOrders();
      }
    } catch (e) {
      console.warn("Failed flushing offline orders:", e);
    }
  };

  // Quick Sold-out Toggle Handler
  const handleToggleItemAvailability = async (item, e) => {
    if (e) e.stopPropagation();
    const currentStatus = item.customizations?.is_available !== false;
    const newStatus = !currentStatus;

    // Optimistic local update
    setMenuItems(prev => prev.map(m => {
      if (m.id === item.id) {
        return {
          ...m,
          customizations: {
            ...(m.customizations || {}),
            is_available: newStatus
          }
        };
      }
      return m;
    }));

    try {
      const updatedCust = {
        ...(item.customizations || {}),
        is_available: newStatus
      };
      await supabase.from('menu_items').update({ customizations: updatedCust }).eq('id', item.id);
    } catch (err) {
      console.error("Failed toggling item availability:", err);
      fetchMenuItems();
    }
  };

  // Shift Handover Data & Printout Handler (X-Report)
  const getShiftHandoverData = () => {
    const loginTimeStr = localStorage.getItem(`pos_login_time`);
    const loginTime = loginTimeStr ? Number(loginTimeStr) : (Date.now() - 4 * 3600 * 1000);
    const isTestOrder = (o) => (
      o.type === 'test' || o.is_test === true || o.isTest === true || o.items?.is_test === true || String(o.serialNum || o.order_number || '').startsWith('TEST-') || String(o.serialNum || o.order_number || '').startsWith('TEST')
    );
    const todayOrders = orders.filter(o => (o.status === 'completed' || o.status === 'received') && !isTestOrder(o));
    
    // Filter orders created after login time
    const shiftOrders = todayOrders.filter(o => {
      const oTime = new Date(o.timestamp || o.created_at).getTime();
      return oTime >= (loginTime - 60000); // 1 min buffer
    });

    const targetOrders = shiftOrders.length > 0 ? shiftOrders : todayOrders;
    const totalRev = targetOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    
    // Dynamic payment breakdown strictly matching posPaymentMethods configured in backend
    const paymentBreakdown = {};
    (posPaymentMethods && posPaymentMethods.length > 0 ? posPaymentMethods : ['現金', '信用卡', 'LINE Pay']).forEach(m => {
      paymentBreakdown[m] = 0;
    });

    let cashRevenue = 0;
    let linePayRevenue = 0;
    let linePayCount = 0;
    let twqrRevenue = 0;
    let twqrCount = 0;
    let otherOnlineRevenue = 0;
    let otherOnlineCount = 0;
    let uberRevenue = 0;
    let uberCount = 0;
    let pandaRevenue = 0;
    let pandaCount = 0;
    let dineInCount = 0;
    let takeoutCount = 0;

    targetOrders.forEach(o => {
      const orderTotal = Number(o.total) || 0;
      const isUber = o.type === 'uber' || o.type === 'ubereats' || o.paymentMethod === 'ubereats' || String(o.serialNum || o.order_number || '').startsWith('U-');
      const isPanda = o.type === 'foodpanda' || o.type === 'panda' || o.paymentMethod === 'foodpanda' || String(o.serialNum || o.order_number || '').startsWith('P-');

      if (isUber) {
        uberRevenue += orderTotal;
        uberCount += 1;
        return;
      }

      if (isPanda) {
        pandaRevenue += orderTotal;
        pandaCount += 1;
        return;
      }

      if (o.type === 'dine-in') {
        dineInCount += 1;
      } else {
        takeoutCount += 1;
      }

      const pm = String(o.paymentMethod || '').toLowerCase().trim();

      if (pm === 'linepay' || pm === 'line pay' || pm === 'line_pay') {
        linePayRevenue += orderTotal;
        linePayCount += 1;
        if (paymentBreakdown['LINE Pay'] !== undefined) paymentBreakdown['LINE Pay'] += orderTotal;
        else paymentBreakdown['LINE Pay'] = (paymentBreakdown['LINE Pay'] || 0) + orderTotal;
      } else if (pm === 'twqr' || pm === 'twqr_transfer' || pm.includes('twqr') || pm.includes('台灣 pay') || pm.includes('taiwan pay') || pm === '轉帳') {
        twqrRevenue += orderTotal;
        twqrCount += 1;
        if (paymentBreakdown['TWQR'] !== undefined) paymentBreakdown['TWQR'] += orderTotal;
        else paymentBreakdown['TWQR / 台灣Pay'] = (paymentBreakdown['TWQR / 台灣Pay'] || 0) + orderTotal;
      } else if (pm === 'card' || pm === 'credit' || pm === '信用卡' || pm === 'online' || pm === '線上付' || pm === '線上點餐' || pm === 'jkopay' || pm === '街口支付' || pm === '悠遊卡') {
        otherOnlineRevenue += orderTotal;
        otherOnlineCount += 1;
        const key = o.paymentMethod || '信用卡';
        paymentBreakdown[key] = (paymentBreakdown[key] || 0) + orderTotal;
      } else {
        // Cash payment into drawer
        cashRevenue += orderTotal;
        if (paymentBreakdown['現金'] !== undefined) paymentBreakdown['現金'] += orderTotal;
        else paymentBreakdown['現金'] = (paymentBreakdown['現金'] || 0) + orderTotal;
      }
    });

    const nonCashTotal = linePayRevenue + twqrRevenue + otherOnlineRevenue + uberRevenue + pandaRevenue;
    const avgOrderVal = targetOrders.length > 0 ? Math.round(totalRev / targetOrders.length) : 0;

    return {
      storeCode,
      cashierName: cashierName || '店長 (Admin)',
      loginTime,
      orderCount: targetOrders.length,
      totalRevenue: totalRev,
      cashRevenue,
      nonCashTotal,
      linePayRevenue,
      linePayCount,
      twqrRevenue,
      twqrCount,
      otherOnlineRevenue,
      otherOnlineCount,
      paymentBreakdown,
      onlineRevenue: linePayRevenue + twqrRevenue + otherOnlineRevenue,
      uberRevenue,
      uberCount,
      pandaRevenue,
      pandaCount,
      dineInCount,
      takeoutCount,
      avgOrderValue: avgOrderVal
    };
  };

  const handlePrintShiftHandover = () => {
    const shiftData = getShiftHandoverData();
    setPrintPayload({
      type: 'shift',
      data: shiftData,
      storeProfile: {
        ...storeProfile,
        storeName: storeName || storeProfile.storeName
      },
      receiptConfig,
      timestamp: Date.now()
    });
  };

  const handleShiftLogoutOnly = async () => {
    try {
      const sessionKey = prefixNameForStore('SYSTEM_SETTING_ACTIVE_POS_SESSION', storeCode);
      await supabase.from('menu_items').update({ description: JSON.stringify({ user: '', sessionId: '', lastActive: 0 }) }).eq('name', sessionKey);
    } catch (e) {}
    onLogout();
  };

  const handleShiftHandoverAndLogout = async () => {
    handlePrintShiftHandover();
    setTimeout(async () => {
      handleShiftLogoutOnly();
    }, 500);
  };

  const fetchClosedDatesFromCloud = async () => {
    try {
      const closedKey = prefixNameForStore('SYSTEM_SETTING_CLOSED_DATES', storeCode);
      const { data: settingsData } = await supabase
        .from('menu_items')
        .select('description')
        .eq('name', closedKey);
      
      let settingsClosed = [];
      if (settingsData && settingsData.length > 0 && settingsData[0].description) {
        try {
          settingsClosed = JSON.parse(settingsData[0].description);
        } catch (e) {}
      }

      setClosedDates(settingsClosed);
      localStorage.setItem('restaurant_closed_dates', JSON.stringify(settingsClosed));
    } catch (err) {
      console.error("Failed to fetch closed dates from cloud in CashierView:", err);
    }
  };

  // Fetch Menu Items from Supabase (Filtered strictly by storeCode)
  const fetchMenuItems = async () => {
    try {
      const { data, error } = await supabase
        .from('menu_items')
        .select('*')
        .order('id', { ascending: true });
      if (error) throw error;
      if (data) {
        const storeItems = filterItemsByStore(data, storeCode);

        const storeProfileItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_STORE_PROFILE');
        if (storeProfileItem && storeProfileItem.description) {
          try {
            const parsed = JSON.parse(storeProfileItem.description);
            setStoreProfile(parsed);
            if (parsed.storeName) {
              setStoreName(parsed.storeName);
              try { localStorage.setItem(`${storeCode}_store_name`, parsed.storeName); } catch (e) {}
            }
          } catch (e) {}
        } else {
          const storeNameItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_STORE_NAME');
          if (storeNameItem && storeNameItem.description) {
            setStoreName(storeNameItem.description);
            try { localStorage.setItem(`${storeCode}_store_name`, storeNameItem.description); } catch (e) {}
          } else {
            setStoreName(getStoreDisplayName(storeCode));
          }
        }

        const posOrderTypeItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_POS_DEFAULT_ORDER_TYPE');
        if (posOrderTypeItem && posOrderTypeItem.description) {
          setPosDefaultOrderType(posOrderTypeItem.description);
          setOrderType(posOrderTypeItem.description);
        }

        const posPaymentsItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_POS_PAYMENT_METHODS');
        if (posPaymentsItem && posPaymentsItem.description) {
          try {
            const parsed = JSON.parse(posPaymentsItem.description);
            setPosPaymentMethods(parsed);
            if (parsed.length > 0) setSelectedPaymentMethod(parsed[0]);
          } catch (e) {
            setPosPaymentMethods(['現金', '信用卡', 'LINE Pay']);
          }
        }
        const adminPinItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_ADMIN_PIN');
        if (adminPinItem && adminPinItem.description) {
          setAdminPin(adminPinItem.description);
        }
        const orderItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_MENU_ORDER');
        let orderList = [];
        if (orderItem && orderItem.description) {
          try { orderList = JSON.parse(orderItem.description); } catch (e) {}
        }
        
        let currentCategories = categories;
        const categoriesItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_PRODUCT_CATEGORIES');
        if (categoriesItem && categoriesItem.description) {
          try {
            const parsed = JSON.parse(categoriesItem.description);
            if (Array.isArray(parsed) && parsed.length > 0) {
              currentCategories = parsed;
              setCategories(parsed);
              if (!parsed.some(c => c.id === activeCategory)) {
                setActiveCategory(parsed[0].id);
              }
            }
          } catch (e) {}
        } else if (storeCode !== 'dragon') {
          currentCategories = [{ id: 'specialties', name: '精選推薦', icon: '🔥' }];
          setCategories(currentCategories);
          setActiveCategory('specialties');
        }

                const weightConfigItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_WEIGHT_CONFIG');
        if (weightConfigItem && weightConfigItem.description) {
          try {
            const parsed = JSON.parse(weightConfigItem.description);
            setWeightConfig(parsed);
            if (Array.isArray(parsed.quickWeightPresets)) {
              setQuickPresetsEditStr(parsed.quickWeightPresets.join(', '));
            }
            localStorage.setItem('pos_weight_config', JSON.stringify(parsed));
          } catch (e) {}
        }
        const receiptItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_RECEIPT_CONFIG');
        if (receiptItem && receiptItem.description) {
          try { setReceiptConfig({ ...defaultReceiptConfig, ...JSON.parse(receiptItem.description) }); } catch (e) {}
        }

        const openStatusItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_STORE_OPEN_STATUS');
        if (openStatusItem && openStatusItem.description) {
          try {
            const parsedStatus = JSON.parse(openStatusItem.description);
            const todayStr = getTodayLocalDate();
            setStoreOpenStatus(prev => {
              const alreadyOpenToday = Boolean(prev && (prev.is_open === true || prev.isOpen === true) && prev.open_date === todayStr);
              const cloudOpenToday = Boolean(parsedStatus && (parsedStatus.is_open === true || parsedStatus.isOpen === true) && parsedStatus.open_date === todayStr);
              const cloudClosedToday = Boolean(parsedStatus && (parsedStatus.is_open === false || parsedStatus.isOpen === false) && (parsedStatus.close_date === todayStr || parsedStatus.closed_at?.startsWith(todayStr)));
              // 防止剛開啟 POS 自動開店時，被同步載入中的「昨日已關帳」舊資料覆寫回未開店
              if (alreadyOpenToday && !cloudOpenToday && !cloudClosedToday) {
                return prev;
              }
              try { localStorage.setItem(`${storeCode}_store_open_status`, JSON.stringify(parsedStatus)); } catch (e) {}
              return parsedStatus;
            });
          } catch (e) {}
        }

        const autoOpenKey = prefixNameForStore('SYSTEM_SETTING_AUTO_OPEN_CONFIG', storeCode);
        const autoOpenItem = storeItems.find(item => item.name === autoOpenKey || item.name === 'SYSTEM_SETTING_AUTO_OPEN_CONFIG');
        if (autoOpenItem && autoOpenItem.description) {
          try {
            const parsedCfg = JSON.parse(autoOpenItem.description);
            setAutoOpenConfig(parsedCfg);
            try { localStorage.setItem(`${storeCode}_auto_open_config`, JSON.stringify(parsedCfg)); } catch (e) {}
          } catch (e) {}
        }

        const upgradeCombosItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_UPGRADE_COMBOS');
        if (upgradeCombosItem && upgradeCombosItem.description) {
          try {
            const parsed = JSON.parse(upgradeCombosItem.description);
            if (Array.isArray(parsed) && parsed.length > 0) {
              setUpgradeCombos(parsed);
            }
          } catch (e) {}
        }

        const addonsItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_GLOBAL_ADDONS');
        let currentAddons = storeCode === 'dragon' ? [
          { label: '大腸', priceChange: 15 },
          { label: '豬肚', priceChange: 15 },
          { label: '肉羹', priceChange: 15 },
          { label: '花枝羹', priceChange: 15 },
          { label: '貢丸', priceChange: 15 }
        ] : [];
        if (addonsItem && addonsItem.description) {
          try { currentAddons = JSON.parse(addonsItem.description); } catch (e) {}
        }

        const condimentsItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_GLOBAL_CONDIMENTS');
        let currentCondiments = storeCode === 'dragon' ? [
          { name: '香菜', choices: ['正常', '多一點', '不要香菜'], default: '正常' },
          { name: '蒜末', choices: ['正常', '多一點', '不要蒜頭'], default: '正常' },
          { name: '烏醋', choices: ['正常', '多一點', '不要烏醋'], default: '正常' },
          { name: '辣醬', choices: ['不辣', '微辣', '中辣', '大辣'], default: '不辣' }
        ] : [];
        if (condimentsItem && condimentsItem.description) {
          try { currentCondiments = JSON.parse(condimentsItem.description); } catch (e) {}
        }

        const visibleItems = storeItems.filter(item => 
          !item.name.startsWith('SYSTEM_SETTING_') &&
          item.customizations?.is_published !== false
        ).map(item => {
          let updatedCust = item.customizations;
          if (updatedCust) {
            updatedCust = { ...updatedCust };
            if (updatedCust.addons) {
              updatedCust.addons = {
                ...updatedCust.addons,
                options: currentAddons
              };
            }
            if (updatedCust.condiments) {
              updatedCust.condiments = {
                ...updatedCust.condiments,
                options: currentCondiments
              };
            }
          }
          return {
            ...item,
            name: item.name,
            customizations: updatedCust
          };
        });

        if (orderList.length > 0) {
          visibleItems.sort((a, b) => {
            const indexA = orderList.indexOf(String(a.id));
            const indexB = orderList.indexOf(String(b.id));
            if (indexA === -1 && indexB === -1) return 0;
            if (indexA === -1) return 1;
            if (indexB === -1) return -1;
            return indexA - indexB;
          });
        }
        const finalItems = visibleItems.length === 0 
          ? ((storeCode === 'luzhou' || storeCode === 'luzhou7') ? luzhouFallbackMenuItems : (storeCode === 'dragon' ? fallbackMenuItems : []))
          : visibleItems;

        if (visibleItems.length === 0) {
          setMenuItems(finalItems);
        } else {
          setMenuItems(visibleItems);
          try {
            localStorage.setItem(`${storeCode}_restaurant_menu_items`, JSON.stringify(visibleItems));
          } catch (e) {}
        }

        // Auto-select category that contains items if activeCategory has 0 items
        if (finalItems.length > 0) {
          const hasCurrent = finalItems.some(i => (i.category === activeCategory) || (activeCategory === 'combos' && (i.category === 'combos' || i.customizations?.is_combo)));
          if (!hasCurrent) {
            const foundCat = currentCategories.find(c => finalItems.some(i => (i.category === c.id) || (c.id === 'combos' && (i.category === 'combos' || i.customizations?.is_combo))));
            if (foundCat) {
              setActiveCategory(foundCat.id);
            } else if (finalItems[0]?.category) {
              setActiveCategory(finalItems[0].category);
            }
          }
        }
      }
    } catch (err) {
      console.error("Failed to load menu items in CashierView:", err);
      // Fallback from localStorage or default
      const saved = localStorage.getItem(`${storeCode}_restaurant_menu_items`);
      if (saved) {
        try {
          let parsed = JSON.parse(saved);
          if (Array.isArray(parsed) && parsed.length > 0) {
            if (storeCode === 'luzhou' || storeCode === 'luzhou7') {
              parsed = parsed.filter(i => !i.name?.includes('麵線') && !i.name?.includes('沙士') && !i.name?.includes('氣泡飲') && i.category !== 'mee-sua' && !([146, 147, 148, 149, 150, 151, 152, 153, 154, 155].includes(Number(i.id))));
            }
            if (parsed.length > 0) {
              setMenuItems(parsed);
              return;
            }
          }
        } catch (e) {}
      }
      if (storeCode === 'luzhou' || storeCode === 'luzhou7') {
        setMenuItems(luzhouFallbackMenuItems);
      } else if (storeCode === 'dragon') {
        setMenuItems(fallbackMenuItems);
      } else {
        setMenuItems([]);
      }
    }
  };

  const isFetchingOrdersRef = useRef(false);

  const fetchOrders = async () => {
    if (isFetchingOrdersRef.current) return;
    isFetchingOrdersRef.current = true;
    try {
      // 加上今日時間區間 (created_at >= todayStartISO) 搭配主鍵 id 降冪索引，只抓取今日訂單不浪費流量載入跨日舊單
      const todayStr = getTodayLocalDate();
      const todayStartISO = new Date(`${todayStr}T00:00:00+08:00`).toISOString();
      const { data, error } = await supabase
        .from('orders')
        .select('*')
        .gte('created_at', todayStartISO)
        .order('id', { ascending: false })
        .limit(100);

      if (error) throw error;
      if (data) {
        const storeOrders = filterOrdersByStore(data, storeCode);
        const clientOrders = storeOrders.filter(o => {
          const orderDate = new Date(o.created_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
          let itemsData = o.items;
          if (typeof itemsData === 'string') {
            try { itemsData = JSON.parse(itemsData); } catch (e) { itemsData = {}; }
          }
          return orderDate === todayStr && itemsData?.customerName !== 'SYSTEM_STORE_CLOSE' && o.status !== 'deleted';
        });
        const mapped = clientOrders.map(formatSupabaseOrder).filter(Boolean);
        
        // Sorting priority: 1. Serial number (smallest to largest), 2. Takeout first then Dine-in
        const getSerialNum = (order) => {
          const s = String(order.serialNum || order.order_number || order.id || '');
          const m = s.match(/\d+/);
          return m ? parseInt(m[0], 10) : 999999;
        };

        const getTypePriority = (order) => {
          const isUber = order.type === 'uber' || order.type === 'ubereats' || String(order.serialNum || order.order_number || '').startsWith('U-');
          const isPanda = order.type === 'foodpanda' || order.type === 'panda' || String(order.serialNum || order.order_number || '').startsWith('P-');
          if (isUber || isPanda) return 3; // Delivery orders
          const isTakeout = order.type === 'takeout' || order.type === '外帶' || order.type === '自取';
          return isTakeout ? 1 : 2; // 1 for Takeout, 2 for Dine-in
        };

        const sorted = mapped.sort((a, b) => {
          // 0. 待出餐/未完成 (received) 優先排在最前面，防止新單被淹沒
          const isPendingA = (a.status === 'received');
          const isPendingB = (b.status === 'received');
          if (isPendingA !== isPendingB) return isPendingA ? -1 : 1;

          // 1. 數字小到大 (Number from smallest to largest)
          const numA = getSerialNum(a);
          const numB = getSerialNum(b);
          if (numA !== numB) return numA - numB;

          // 2. 先外帶再內用 (Takeout first, then Dine-in)
          const typeA = getTypePriority(a);
          const typeB = getTypePriority(b);
          if (typeA !== typeB) return typeA - typeB;

          return b.timestamp - a.timestamp;
        });

        setOrders(sorted);

        // 🔄 銷售自動扣庫存 (肉包、皮蛋、飲品、加料等)
        try {
          processBatchPendingOrders(clientOrders, storeCode);
        } catch (invErr) {
          console.warn("[CashierView] Batch inventory deduction warning:", invErr);
        }

        // 首次載入時，將現有訂單 ID 登記為已知，避免重新整理畫面時誤把歷史舊單當成新單猛響鈴
        if (!isInitialOrdersLoaded.current) {
          clientOrders.forEach(o => {
            if (o.id) knownAlertedOrderIds.current.add(String(o.id));
          });
          isInitialOrdersLoaded.current = true;
        } else {
          // 1. 若有尚未通知過的顧客手機線上點餐 (received 或 preparing)，強制補發彈窗與鈴聲！
          const unalertedOnlineOrders = clientOrders.filter(o => {
            const orderId = String(o.id);
            if (knownAlertedOrderIds.current.has(orderId)) return false;
            if (o.status === 'deleted' || o.status === 'cancelled') return false;

            let itemsData = o.items;
            if (typeof itemsData === 'string') {
              try { itemsData = JSON.parse(itemsData); } catch (e) { itemsData = {}; }
            }
            if (itemsData?.customerName === 'SYSTEM_STORE_CLOSE') return false;

            const orderNumStr = String(o.order_number || '');
            const isTest = orderNumStr.startsWith('TEST-') || o.type === 'test' || itemsData?.is_test === true;
            if (isTest) return false;

            // 外送平台（Uber / 熊貓）排除在顧客自取/內用提醒之外
            const isDelivery = orderNumStr.startsWith('U-') || orderNumStr.startsWith('P-') ||
              o.type === 'uber' || o.type === 'ubereats' || o.type === 'foodpanda' || o.type === 'panda' || o.type === 'delivery' ||
              itemsData?.source === 'foodpanda' || itemsData?.source === 'uber' || itemsData?.source === 'uber_sync' ||
              String(itemsData?.customerName || '').includes('熊貓') || String(itemsData?.customerName || '').includes('Uber');
            if (isDelivery) return false;

            const isCust = Boolean(
              itemsData?.source === 'customer' ||
              o.source === 'customer' ||
              itemsData?.orderChannel === '線上點餐' ||
              itemsData?.channel === '線上點餐' ||
              itemsData?.pickupTime ||
              (itemsData?.customerPhone && itemsData.customerPhone.length > 0)
            );

            return isCust && (o.status === 'received' || o.status === 'preparing');
          });

          for (const order of unalertedOnlineOrders.reverse()) {
            notifyNewIncomingOrder(order);
          }

          // 2. 若開啟自動出單功能，針對未列印單據執行出單
          if (isAutoPrintEnabledRef.current) {
            const unprintedOrders = clientOrders.filter(o => {
              const orderId = String(o.id);
              const orderNum = o.order_number;
              if (locallyPrintedOrders.current.has(orderId) || (orderNum && locallyPrintedOrders.current.has(orderNum))) {
                return false;
              }
              if (o.status !== 'received' && o.status !== 'preparing') return false;
              let itemsData = o.items;
              if (typeof itemsData === 'string') {
                try { itemsData = JSON.parse(itemsData); } catch (e) { itemsData = {}; }
              }
              return !itemsData || !itemsData.is_printed;
            });

            for (const order of unprintedOrders) {
              if (!isAutoPrintEnabledRef.current) break;
              const orderId = String(order.id);
              const orderNum = order.order_number;
              locallyPrintedOrders.current.add(orderId);
              if (orderNum) locallyPrintedOrders.current.add(orderNum);

              const itemsData = typeof order.items === 'string' ? JSON.parse(order.items) : order.items;
              const updatedItems = { ...itemsData, is_printed: true };
              supabase
                .from('orders')
                .update({ items: updatedItems })
                .eq('id', order.id)
                .then(() => {})
                .catch(() => {});

              const mappedOrder = formatSupabaseOrder(order);
              if (mappedOrder) {
                printReceipt(mappedOrder);
              }
            }
          }
        }
      }
    } catch (err) {
      console.error("Failed to load orders in CashierView:", err);
    } finally {
      isFetchingOrdersRef.current = false;
    }
  };

  useEffect(() => {
    fetchMenuItems();
    fetchClosedDatesFromCloud();
    fetchOrders();
  }, [storeCode]);

  // 🔔 統整處理新進線上/雲端訂單的彈窗提醒、鈴聲廣播與自動列印
  const notifyNewIncomingOrder = (rawOrder) => {
    if (!rawOrder) return;
    const orderId = String(rawOrder.id);
    const orderNum = String(rawOrder.order_number || '');

    // 避免同一張訂單被重複跳窗通知
    if (knownAlertedOrderIds.current.has(orderId)) {
      return;
    }
    knownAlertedOrderIds.current.add(orderId);

    let itemsData = rawOrder.items;
    if (typeof itemsData === 'string') {
      try { itemsData = JSON.parse(itemsData); } catch (e) { itemsData = {}; }
    }
    if (itemsData?.customerName === 'SYSTEM_STORE_CLOSE') return;

    // 若本機剛剛才在 POS 結帳出單，則略過本機結帳單的提醒
    if (locallyPrintedOrders.current.has(orderId) || (orderNum && locallyPrintedOrders.current.has(orderNum))) {
      return;
    }

    const mappedOrder = formatSupabaseOrder(rawOrder);
    if (!mappedOrder) return;

    // 🔄 銷售自動扣庫存 (新進線上/外送訂單即時扣減)
    try {
      deductInventoryForOrder(rawOrder, storeCode);
    } catch (invErr) {
      console.warn('[CashierView] Incoming order inventory deduction warning:', invErr);
    }

    // 外送平台訂單（Uber Eats / 熊貓 foodpanda）已由背景進程自動出單，免除店員手動點擊「確認接單」的阻擋式彈窗
    const isDeliveryOrder = mappedOrder.type === 'uber' || mappedOrder.type === 'foodpanda' || mappedOrder.type === 'delivery' ||
      String(mappedOrder.serialNum || mappedOrder.order_number || '').startsWith('U-') ||
      String(mappedOrder.serialNum || mappedOrder.order_number || '').startsWith('P-') ||
      String(mappedOrder.customerName || '').includes('熊貓') || String(mappedOrder.customerName || '').includes('Uber');

    // 1. 播放招牌雙重叮咚清脆鈴聲與語音播報
    triggerChime();
    speakOrderAnnouncement(mappedOrder);

    // 2. 僅對【顧客手機線上點餐】彈出醒目置中新訂單確認彈窗；外送平台直接免按確認
    if (!isDeliveryOrder) {
      setNewOrderAlert(mappedOrder);
      if (newOrderAlertTimeoutRef.current) clearTimeout(newOrderAlertTimeoutRef.current);
    }

    // 3. 若開啟自動出單且該單尚未出單，立即送印
    if (isAutoPrintEnabledRef.current && !itemsData?.is_printed) {
      locallyPrintedOrders.current.add(orderId);
      if (orderNum) locallyPrintedOrders.current.add(orderNum);
      printReceipt(mappedOrder);

      const updatedItems = { ...itemsData, is_printed: true };
      supabase
        .from('orders')
        .update({ items: updatedItems })
        .eq('id', rawOrder.id)
        .then(() => {})
        .catch(err => console.warn('Failed to update is_printed:', err));
    }
  };

  // 📡 Realtime 雲端推播監聽 (單筆增量更新，嚴禁於推播內重抓全表，支援斷線重連與節流喚醒)
  const lastFetchOrdersAtRef = useRef(0);
  const throttledFetchOrders = () => {
    const now = Date.now();
    if (now - lastFetchOrdersAtRef.current < 30000) return;
    lastFetchOrdersAtRef.current = now;
    fetchOrders();
  };

  useEffect(() => {
    let ordersChannel = null;
    let reconnectTimer = null;

    const sortCashierOrders = (list) => {
      const getSerialNum = (order) => {
        const s = String(order.serialNum || order.order_number || order.id || '');
        const m = s.match(/\d+/);
        return m ? parseInt(m[0], 10) : 999999;
      };
      const getTypePriority = (order) => {
        const isUber = order.type === 'uber' || order.type === 'ubereats' || String(order.serialNum || order.order_number || '').startsWith('U-');
        const isPanda = order.type === 'foodpanda' || order.type === 'panda' || String(order.serialNum || order.order_number || '').startsWith('P-');
        if (isUber || isPanda) return 3;
        const isTakeout = order.type === 'takeout' || order.type === '外帶' || order.type === '自取';
        return isTakeout ? 1 : 2;
      };
      return [...list].sort((a, b) => {
        const isPendingA = (a.status === 'received');
        const isPendingB = (b.status === 'received');
        if (isPendingA !== isPendingB) return isPendingA ? -1 : 1;
        const numA = getSerialNum(a);
        const numB = getSerialNum(b);
        if (numA !== numB) return numA - numB;
        const typeA = getTypePriority(a);
        const typeB = getTypePriority(b);
        if (typeA !== typeB) return typeA - typeB;
        return (b.timestamp || 0) - (a.timestamp || 0);
      });
    };

    const setupRealtimeChannel = () => {
      if (ordersChannel) {
        try { supabase.removeChannel(ordersChannel); } catch (e) {}
      }
      const channelId = `pos_realtime_${storeCode}_${Date.now()}`;
      ordersChannel = supabase.channel(channelId)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, (payload) => {
          const todayStr = getTodayLocalDate();
          if (payload.eventType === 'DELETE' && payload.old?.id) {
            setOrders(prev => prev.filter(o => String(o.id) !== String(payload.old.id)));
            return;
          }
          const rawRow = payload.new;
          if (!rawRow) return;
          const storeMatched = filterOrdersByStore([rawRow], storeCode);
          if (storeMatched.length === 0) return;

          const orderDate = rawRow.created_at
            ? new Date(rawRow.created_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })
            : todayStr;
          let itemsData = rawRow.items;
          if (typeof itemsData === 'string') {
            try { itemsData = JSON.parse(itemsData); } catch (e) { itemsData = {}; }
          }

          if (orderDate !== todayStr || itemsData?.customerName === 'SYSTEM_STORE_CLOSE' || rawRow.status === 'deleted') {
            setOrders(prev => prev.filter(o => String(o.id) !== String(rawRow.id)));
            return;
          }

          const formatted = formatSupabaseOrder(rawRow);
          if (!formatted) return;

          setOrders(prev => {
            const exists = prev.some(o => String(o.id) === String(formatted.id));
            const next = exists
              ? prev.map(o => (String(o.id) === String(formatted.id) ? formatted : o))
              : [formatted, ...prev];
            return sortCashierOrders(next);
          });

          if (payload.eventType === 'INSERT') {
            notifyNewIncomingOrder(rawRow);
            try {
              processBatchPendingOrders([rawRow], storeCode);
            } catch (invErr) {}
          }
        })
        .subscribe((status) => {
          if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            console.warn(`[POS Realtime] 狀態異常 (${status})，將於 10 秒後自動重新連線...`);
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(setupRealtimeChannel, 10000);
          }
        });
    };

    setupRealtimeChannel();

    // 視窗切回前景或網路恢復時，以 30 秒節流同步，避免頻繁切換分頁浪費流量
    const handleReactivate = () => {
      throttledFetchOrders();
    };
    const handleOnline = () => {
      setupRealtimeChannel();
      throttledFetchOrders();
    };
    window.addEventListener('focus', handleReactivate);
    window.addEventListener('online', handleOnline);
    const handleVis = () => {
      if (document.visibilityState === 'visible') throttledFetchOrders();
    };
    document.addEventListener('visibilitychange', handleVis);

    return () => {
      if (ordersChannel) supabase.removeChannel(ordersChannel);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      window.removeEventListener('focus', handleReactivate);
      window.removeEventListener('online', handleOnline);
      document.removeEventListener('visibilitychange', handleVis);
    };
  }, [storeCode]);

  // 🛡️ 低頻背景保底同步 (每 2 分鐘且僅於前景分頁執行，搭配 Realtime 單筆推播大幅節省 Supabase 流量)
  useEffect(() => {
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      lastFetchOrdersAtRef.current = Date.now();
      fetchOrders();
    }, 120000);

    return () => clearInterval(interval);
  }, [storeCode]);

  // Calculate total price in cart
  const cartTotal = cart.reduce((sum, item) => sum + item.totalPrice, 0);

  // Calculate discount amount and final total
  let discountAmount = 0;
  if (discountType === 'percent') {
    discountAmount = Math.round(cartTotal * (discountValue / 100));
  } else if (discountType === 'amount') {
    discountAmount = discountValue;
  }
  const finalTotal = Math.max(0, cartTotal - discountAmount);

  // Calculate change
  useEffect(() => {
    const received = parseFloat(cashReceived) || 0;
    if (received >= finalTotal) {
      setChangeAmount(received - finalTotal);
    } else {
      setChangeAmount(0);
    }
  }, [cashReceived, finalTotal]);

  // Handle adding product to cart (Supports Weight & Unit Dual Pricing)
  const handleProductClick = (item) => {
    if (item.customizations?.is_available === false) {
      alert(`「${item.name}」已售完！無法加入訂單。`);
      return;
    }

    // Check if item is weight-based (按斤/台斤/公斤/秤重賣)
    const isWeightItem = item.pricing_mode === 'weight' ||
      item.customizations?.pricing_mode === 'weight' ||
      item.unit === '斤' || item.unit === '台斤' || item.unit === '公斤' || item.unit === '兩' || item.unit === 'g' || item.unit === 'kg' ||
      item.name.includes('/斤') || item.name.includes('/台斤') || item.name.includes('/公斤') || item.name.includes('(斤)');

    if (isWeightItem) {
      setActiveWeightItem(item);
      setInputGrossWeight('');
      setInputTareWeight(String(weightConfig.defaultTare || 0));
      setWeightDiscount(0);
      setWeightItemNotes('');
      setShowWeightPromptModal(true);
      return;
    }

    const canUpgrade = (upgradeCombos || defaultUpgradeCombos).some(pkg => isComboApplicableToItem(pkg, item));
    if (item.customizations || canUpgrade) {
      // Open customization modal
      setActiveItemForModal(item);
    } else {
      // Add straight to cart (no customizations)
      const existing = cart.find(c => c.id === item.id && (!c.specs || c.specs.length === 0));
      if (existing) {
        setCart(cart.map(c => 
          c.cartId === existing.cartId 
            ? { ...c, quantity: c.quantity + 1, totalPrice: c.totalPrice + item.price }
            : c
        ));
      } else {
        const cartItem = {
          cartId: `${item.id}-${Date.now()}`,
          id: item.id,
          name: item.name,
          basePrice: item.price,
          itemPrice: item.price,
          totalPrice: item.price,
          quantity: 1,
          specs: [],
          image: item.image
        };
        setCart([...cart, cartItem]);
      }
    }
  };

  const handleEditCartItem = (cartItem) => {
    const matchedProduct = menuItems.find(p => p.id === cartItem.id) || {
      id: cartItem.id,
      name: cartItem.name,
      price: cartItem.basePrice || cartItem.itemPrice,
      image: cartItem.image,
      customizations: cartItem.customizations
    };
    setEditingCartItem(cartItem);
    setActiveItemForModal(matchedProduct);
  };

  const handleAddToCartFromModal = (newCartItem) => {
    if (editingCartItem) {
      setCart(cart.map(c => c.cartId === editingCartItem.cartId ? { ...newCartItem, cartId: editingCartItem.cartId } : c));
      setEditingCartItem(null);
    } else {
      setCart([...cart, newCartItem]);
    }
    setActiveItemForModal(null);
  };

  // 🏁 Handle Daily Closing (今日打烊收店 / Z-Report)
  const handleDailyClosingAndLock = async () => {
    if (!window.confirm("⚠️ 確定要執行【今日打烊收店】嗎？\n系統將自動列印本日日結單 (Z-Report)，關閉顧客線上點餐，並鎖定今日收銀帳目。")) {
      return;
    }

    try {
      // 1. Trigger Daily Closing Receipt Printout
      handlePrintDailyClosing();

      const todayStr = getTodayLocalDate();

      // 2. Mark store closed in storeOpenStatus
      const openStatusKey = prefixNameForStore('SYSTEM_SETTING_STORE_OPEN_STATUS', storeCode);
      const newStatus = {
        is_open: false,
        open_date: todayStr,
        closed_at: new Date().toISOString(),
        closed_by: cashierName || '櫃檯人員'
      };
      setStoreOpenStatus(newStatus);
      try { localStorage.setItem(`${storeCode}_store_open_status`, JSON.stringify(newStatus)); } catch (e) {}
      try {
        const { data: existOpen } = await supabase.from('menu_items').select('id, description').eq('name', openStatusKey);
        if (existOpen && existOpen.length > 0) {
          await supabase.from('menu_items').update({ description: JSON.stringify(newStatus) }).eq('name', openStatusKey);
        } else {
          await supabase.from('menu_items').insert([{ name: openStatusKey, price: 0, category: 'settings', description: JSON.stringify(newStatus) }]);
        }
      } catch (e) {}

      // 3. Add today to closedDates and sync
      const updated = Array.from(new Set([...closedDates, todayStr]));
      setClosedDates(updated);
      localStorage.setItem(`${storeCode}_restaurant_closed_dates`, JSON.stringify(updated));
      localStorage.setItem('restaurant_closed_dates', JSON.stringify(updated));
      window.dispatchEvent(new Event('storage'));

      const closedKey = prefixNameForStore('SYSTEM_SETTING_CLOSED_DATES', storeCode);
      const { data: exist } = await supabase.from('menu_items').select('id, description').eq('name', closedKey);
      if (exist && exist.length > 0) {
        await supabase.from('menu_items').update({ description: JSON.stringify(updated) }).eq('name', closedKey);
      } else {
        await supabase.from('menu_items').insert([{ name: closedKey, price: 0, category: 'settings', description: JSON.stringify(updated) }]);
      }
    } catch (err) {
      console.error("Failed executing daily closing:", err);
      alert("收店過程中發生錯誤，請檢查網路連線。");
    }
  };

  // 🛎️ POS Store Opening / Closing Toggle (開店 / 打烊)
  const handleToggleStoreOpen = async () => {
    const todayStr = getTodayLocalDate();
    const openStatusKey = prefixNameForStore('SYSTEM_SETTING_STORE_OPEN_STATUS', storeCode);

    if (isStoreOpenToday) {
      if (!confirm("⚠️ 確定要【暫停/打烊】今日線上點餐嗎？\n顧客將無法繼續透過線上掃碼送出點餐。")) {
        return;
      }
      const newStatus = {
        is_open: false,
        open_date: todayStr,
        closed_at: new Date().toISOString(),
        closed_by: cashierName || '櫃檯人員'
      };
      setStoreOpenStatus(newStatus);
      try { localStorage.setItem(`${storeCode}_store_open_status`, JSON.stringify(newStatus)); } catch (e) {}
      try {
        const { data: exist } = await supabase.from('menu_items').select('id, description').eq('name', openStatusKey);
        if (exist && exist.length > 0) {
          await supabase.from('menu_items').update({ description: JSON.stringify(newStatus) }).eq('name', openStatusKey);
        } else {
          await supabase.from('menu_items').insert([{ name: openStatusKey, price: 0, category: 'settings', description: JSON.stringify(newStatus) }]);
        }
        alert("🔴 已暫停今日線上點餐服務。");
      } catch (err) {
        console.error("Failed to update store open status:", err);
      }
    } else {
      if (!confirm("🛎️ 確定要執行【今日開店】嗎？\n開店後將正式開放顧客進行線上點餐！")) {
        return;
      }
      const newStatus = {
        is_open: true,
        open_date: todayStr,
        opened_at: new Date().toISOString(),
        opened_by: cashierName || '櫃檯人員'
      };
      setStoreOpenStatus(newStatus);
      try { localStorage.setItem(`${storeCode}_store_open_status`, JSON.stringify(newStatus)); } catch (e) {}

      // If today was marked closed in closedDates, automatically unlock!
      if (closedDates.includes(todayStr)) {
        const updatedClosed = closedDates.filter(d => d !== todayStr);
        setClosedDates(updatedClosed);
        localStorage.setItem(`${storeCode}_restaurant_closed_dates`, JSON.stringify(updatedClosed));
        const closedKey = prefixNameForStore('SYSTEM_SETTING_CLOSED_DATES', storeCode);
        try {
          await supabase.from('menu_items').update({ description: JSON.stringify(updatedClosed) }).eq('name', closedKey);
        } catch (e) {}
      }

      try {
        const { data: exist } = await supabase.from('menu_items').select('id, description').eq('name', openStatusKey);
        if (exist && exist.length > 0) {
          await supabase.from('menu_items').update({ description: JSON.stringify(newStatus) }).eq('name', openStatusKey);
        } else {
          await supabase.from('menu_items').insert([{ name: openStatusKey, price: 0, category: 'settings', description: JSON.stringify(newStatus) }]);
        }
        alert("🟢 【今日開店】成功！顧客線上點餐已正式開放。");
      } catch (err) {
        console.error("Failed to update store open status:", err);
      }
    }
  };

  // Update Order Status (received -> ready -> completed / deleted)
  const handleUpdateOrderStatus = async (orderId, newStatus) => {
    // 1. Optimistic instant UI update (0ms feedback)
    setOrders(prev => prev.map(o => (String(o.id) === String(orderId)) ? { ...o, status: newStatus } : o));

    try {
      const { error } = await supabase
        .from('orders')
        .update({ status: newStatus })
        .eq('id', orderId);

      if (error) throw error;
    } catch (err) {
      console.error("Failed to update order status:", err);
      fetchOrders();
      alert("更新訂單狀態失敗，請確認網路連線。");
    }
  };

  // Open edit modal for submitted POS order
  const handleOpenEditPosOrderModal = (order) => {
    setEditingPosOrder(order);
    setEditOrderType(order.type || 'dine-in');
    setEditOrderTable(order.tableNumber || order.tableName || '');
    setEditOrderCust(order.customerName || '');
    setEditOrderRemarks(order.remarks || '');
    setEditOrderTotal(String(order.total || 0));
    setEditOrderPayment(order.paymentMethod || '現金');
    setEditOrderItems(Array.isArray(order.items) ? order.items.map(i => ({ ...i })) : []);
  };

  const handleSavePosOrderEdit = async (e) => {
    e.preventDefault();
    if (!editingPosOrder) return;

    try {
      const numericId = Number(editingPosOrder.id);
      const newTotal = Number(editOrderTotal) || 0;

      const updatedItemsPayload = {
        cart: editOrderItems,
        cashier: editingPosOrder.cashier,
        remarks: editOrderRemarks.trim(),
        pickupTime: editingPosOrder.pickupTime,
        customerName: editOrderCust.trim() || (editOrderType === 'dine-in' && editOrderTable ? `內用 ${editOrderTable} 號桌` : (editOrderType === 'uber' || editOrderType === 'ubereats' ? '🛵 Uber Eats 外送' : '現場外帶')),
        customerPhone: editingPosOrder.customerPhone,
        paymentMethod: editOrderPayment.trim()
      };

      const { error } = await supabase
        .from('orders')
        .update({
          total: newTotal,
          type: editOrderType,
          table_number: editOrderType === 'dine-in' ? (editOrderTable || null) : null,
          items: updatedItemsPayload
        })
        .eq('id', isNaN(numericId) ? editingPosOrder.id : numericId);

      if (error) throw error;

      alert("🎉 訂單內容修改成功！");
      setEditingPosOrder(null);
      fetchOrders();
    } catch (err) {
      console.error("Failed to save POS order edit:", err);
      alert("修改失敗：" + (err.message || "請檢查網路連線"));
    }
  };

  // Modify item quantity in POS cart
  const handleUpdateQty = (cartId, delta) => {
    setCart(cart.map(c => {
      if (c.cartId === cartId) {
        const nextQty = Math.max(1, c.quantity + delta);
        return {
          ...c,
          quantity: nextQty,
          totalPrice: c.itemPrice * nextQty
        };
      }
      return c;
    }));
  };

  // Remove item from POS cart
  const handleRemoveFromCart = (cartId) => {
    setCart(cart.filter(c => c.cartId !== cartId));
  };

  // Quick cash keypad actions
  const handleQuickCash = (amount) => {
    const current = parseFloat(cashReceived) || 0;
    setCashReceived(String(current + amount));
  };

  const handleClearCash = () => {
    setCashReceived('');
  };

  // Void / Delete POS Order Handler
  const handleDeletePosOrder = async (orderId, serialNum) => {
    const targetOrder = orders.find(o => String(o.id) === String(orderId));
    const isCust = Boolean(targetOrder?.isOnline || targetOrder?.source === 'customer' || targetOrder?.pickupTime);
    const alertMsg = isCust
      ? `⚠️ 警告：訂單【${serialNum || orderId}】為【顧客手機線上點餐】！\n確定要作廢此筆顧客訂單嗎？\n作廢後該筆單據將移至【已作廢】分頁，可隨時查看或復原。`
      : `⚠️ 確定要作廢/刪除訂單【${serialNum || orderId}】嗎？\n作廢後該筆單據將移至【已作廢】分頁，並可在財務記帳系統中查閱或復原。`;

    if (!window.confirm(alertMsg)) {
      return;
    }

    const reason = window.prompt("請輸入作廢/刪除原因 (例如: 客人點錯、取消棄單、測試單)：", "客人取消點餐");
    if (reason === null) return; // User cancelled prompt
    const trimmedReason = reason.trim() || '未填寫原因';

    try {
      const numericId = Number(orderId);
      const nowStr = new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
      const updatedRemarks = `${targetOrder?.remarks || ''} [POS作廢 - 原因: ${trimmedReason}] [經手: ${cashierName || '店長 (Admin)'} ${nowStr}]`.trim();

      const updatedItems = {
        cart: targetOrder?.items || [],
        source: targetOrder?.source || 'pos',
        storeCode: storeCode,
        cashier: targetOrder?.cashier || cashierName || '店長 (Admin)',
        customerName: targetOrder?.customerName || '',
        customerPhone: targetOrder?.customerPhone || '',
        pickupTime: targetOrder?.pickupTime || '',
        paymentMethod: targetOrder?.paymentMethod || 'cash',
        remarks: updatedRemarks
      };

      const { error } = await supabase.from('orders').update({
        status: 'deleted',
        items: updatedItems
      }).eq('id', isNaN(numericId) ? orderId : numericId);

      if (error) throw error;

      localStorage.setItem('pos_order_deleted_sync', String(Date.now()));
      window.dispatchEvent(new Event('storage'));
      fetchOrders();
      alert(`🗑️ 訂單【${serialNum || orderId}】已移至【已作廢】分頁！如需復原可至【已作廢】分頁點選復原。`);
    } catch (err) {
      console.error("Failed to delete/void order in CashierView:", err);
      alert("作廢訂單失敗，請檢查網路連線！");
    }
  };

  // Restore Deleted / Voided POS Order Handler
  const handleRestorePosOrder = async (orderId, serialNum) => {
    if (!window.confirm(`⚠️ 確定要復原訂單【${serialNum || orderId}】嗎？\n復原後該筆單據將重新顯示於 POS 系統中。`)) {
      return;
    }

    try {
      const numericId = Number(orderId);
      const targetOrder = orders.find(o => String(o.id) === String(orderId));
      const nowStr = new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
      const updatedRemarks = `${targetOrder?.remarks || ''} [POS復原] [經手: ${cashierName || '店長 (Admin)'} ${nowStr}]`.trim();

      const updatedItems = {
        cart: targetOrder?.items || [],
        source: targetOrder?.source || 'pos',
        storeCode: storeCode,
        cashier: targetOrder?.cashier || cashierName || '店長 (Admin)',
        customerName: targetOrder?.customerName || '',
        customerPhone: targetOrder?.customerPhone || '',
        pickupTime: targetOrder?.pickupTime || '',
        paymentMethod: targetOrder?.paymentMethod || 'cash',
        remarks: updatedRemarks
      };

      const restoredStatus = (targetOrder?.source === 'customer' || targetOrder?.isOnline) ? 'received' : 'completed';

      const { error } = await supabase.from('orders').update({
        status: restoredStatus,
        items: updatedItems
      }).eq('id', isNaN(numericId) ? orderId : numericId);

      if (error) throw error;

      fetchOrders();
      alert(`✓ 訂單【${serialNum || orderId}】已成功復原！`);
    } catch (err) {
      console.error("Failed to restore order in CashierView:", err);
      alert("復原訂單失敗，請檢查網路連線！");
    }
  };

  // Submit POS Order to Supabase with auto-retry and print isolation
  const handleCheckoutSubmit = async (e) => {
    e.preventDefault();
    if (isSubmittingOrder) return;

    if (cart.length === 0) {
      alert("收銀購物車內尚無餐點項目！");
      return;
    }

    const received = isCash ? (parseFloat(cashReceived) || 0) : finalTotal;
    if (isCash && received < finalTotal) {
      alert(`實收現金金額不足！還缺 NT$ ${finalTotal - received}`);
      return;
    }

    setIsSubmittingOrder(true);

    try {
      // 1. Generate serial number (I-001, O-001, U-001 or P-001 daily format, max number + 1 logic)
      const prefix = orderType === 'dine-in' ? 'I' : ((orderType === 'uber' || orderType === 'ubereats') ? 'U' : ((orderType === 'foodpanda' || orderType === 'panda') ? 'P' : 'O'));
      const now = new Date();
      const taipeiDateStr = now.toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
      const todayTaipeiISO = new Date(`${taipeiDateStr}T00:00:00+08:00`).toISOString();

      let maxNum = 0;
      // 1. Fast in-memory check from existing loaded orders (0ms, no network delay)
      if (orders && orders.length > 0) {
        orders.forEach(o => {
          const numStr = String(o.serialNum || o.order_number || '');
          if (numStr.startsWith(prefix + '-')) {
            const num = parseInt(numStr.replace(/[^0-9]/g, ''), 10);
            if (!isNaN(num) && num > maxNum) maxNum = num;
          }
        });
      }

      // 2. Only query Supabase if not yet found in memory (using primary key id.desc index)
      if (maxNum === 0) {
        try {
          const { data: recentOrders } = await supabase
            .from('orders')
            .select('order_number, type, created_at')
            .gte('created_at', todayTaipeiISO)
            .order('id', { ascending: false })
            .limit(60);

          if (recentOrders && recentOrders.length > 0) {
            recentOrders.forEach(o => {
              if (o.created_at >= todayTaipeiISO && o.type === orderType && o.order_number && o.order_number.startsWith(prefix + '-')) {
                const num = parseInt(o.order_number.replace(/[^0-9]/g, ''), 10);
                if (!isNaN(num) && num > maxNum) {
                  maxNum = num;
                }
              }
            });
          }
        } catch (err) {
          console.warn("Failed to get today max order num:", err);
        }
      }

      const serialNum = `${prefix}-${String(maxNum + 1).padStart(3, '0')}`;
      locallyPrintedOrders.current.add(serialNum);

      let payMethodKey = 'cash';
      let payMethodLabel = '現金';
      if (orderType === 'uber' || orderType === 'ubereats') {
        payMethodKey = 'ubereats';
        payMethodLabel = 'Uber Eats';
      } else if (orderType === 'foodpanda' || orderType === 'panda') {
        payMethodKey = 'foodpanda';
        payMethodLabel = 'foodpanda';
      } else if (!isCash) {
        if (selectedPaymentMethod === 'LINE Pay' || selectedPaymentMethod.toLowerCase() === 'linepay') {
          payMethodKey = 'linepay';
          payMethodLabel = 'LINE Pay';
        } else if (selectedPaymentMethod === 'TWQR' || selectedPaymentMethod.toLowerCase().includes('twqr') || selectedPaymentMethod.includes('台灣 Pay')) {
          payMethodKey = 'twqr';
          payMethodLabel = 'TWQR';
        } else {
          payMethodKey = selectedPaymentMethod;
          payMethodLabel = selectedPaymentMethod;
        }
      }

      const orderPayload = {
        order_number: serialNum,
        items: {
          source: 'pos',
          storeCode: storeCode,
          store_code: storeCode,
          cart: cart.map(c => ({
            id: c.id,
            name: c.name,
            price: c.price,
            quantity: c.quantity,
            totalPrice: c.totalPrice,
            specs: c.specs
          })),
          customerName: orderType === 'dine-in' 
            ? (tableNumber ? `內用 ${tableNumber} 號桌 (POS)` : '內用點餐 (POS)') 
            : ((orderType === 'uber' || orderType === 'ubereats')
                ? (custName.trim() ? `Uber Eats (${custName.trim()})` : '🛵 Uber Eats 外送')
                : ((orderType === 'foodpanda' || orderType === 'panda')
                    ? (custName.trim() ? `foodpanda (${custName.trim()})` : '🐼 熊貓外送')
                    : (custName.trim() || '現場外帶 (POS)'))),
          customerPhone: '',
          pickupTime: '',
          paymentMethod: payMethodKey,
          paymentNote: paymentNote.trim(),
          transferLast5: paymentNote.trim(),
          remarks: paymentNote.trim() ? `【${payMethodLabel}註記: ${paymentNote.trim()}】` : "",
          cashier: cashierName || localStorage.getItem('cashier_name') || '店長 (Admin)'
        },
        total: finalTotal,
        type: orderType,
        table_number: orderType === 'dine-in' ? tableNumber : null,
        status: 'completed',
        payment_status: 'paid'
      };

      // 2. Insert with automatic 3-attempt retry loop
      let dbOrders = null;
      let lastErr = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const { data, error: insertError } = await supabase.from('orders').insert([orderPayload]).select();
          if (insertError) throw insertError;
          if (data && data.length > 0) {
            dbOrders = data;
            break;
          }
        } catch (retryErr) {
          lastErr = retryErr;
          console.warn(`POS order submission attempt ${attempt} failed:`, retryErr);
          if (attempt < 3) {
            await new Promise(res => setTimeout(res, attempt * 400));
          }
        }
      }

      if (!dbOrders || dbOrders.length === 0) {
        throw (lastErr || new Error("伺服器無回應，請確認網路連線"));
      }

      const createdOrder = dbOrders[0];
      const orderToPrint = {
        ...formatSupabaseOrder(createdOrder),
        paymentMethod: payMethodKey,
        paymentNote: paymentNote.trim(),
        transferLast5: paymentNote.trim(),
        cashReceived: received,
        changeAmount: received - finalTotal
      };

      // 3. Print receipt automatically ONLY if isAutoPrintEnabled is true
      if (isAutoPrintEnabledRef.current) {
        try {
          printReceipt(orderToPrint);
        } catch (printErr) {
          console.warn("Print receipt warning:", printErr);
        }
      }

      // 🔄 銷售自動扣庫存 (POS現場單：肉包、皮蛋、飲品、加料等即時扣減)
      try {
        deductInventoryForOrder(createdOrder, storeCode);
      } catch (invErr) {
        console.warn('[CashierView] Immediate POS inventory deduction warning:', invErr);
      }

      setLatestOrder({
        ...createdOrder,
        ...formatSupabaseOrder(createdOrder),
        paymentMethod: payMethodKey,
        paymentNote: paymentNote.trim(),
        transferLast5: paymentNote.trim(),
        cashReceived: received,
        changeAmount: received - finalTotal
      });
      setIsCheckoutModalOpen(false);
      setViewState('success');

      // 4. Immediately refresh cloud orders list in POS so new order shows right away!
      try {
        await fetchOrders();
      } catch (fErr) {
        console.warn("Immediate fetchOrders warning:", fErr);
      }
    } catch (err) {
      console.warn("Supabase order submit failed, falling back to local offline queue:", err);
      
      const prefix = orderType === 'dine-in' ? 'I' : ((orderType === 'uber' || orderType === 'ubereats') ? 'U' : ((orderType === 'foodpanda' || orderType === 'panda') ? 'P' : 'O'));
      const fallbackSerial = `${prefix}-${Date.now().toString().slice(-4)}`;
      const offlineOrder = {
        order_number: fallbackSerial,
        items: {
          cart: cart,
          customerName: orderType === 'dine-in' 
            ? '內用點餐 (POS)' 
            : ((orderType === 'uber' || orderType === 'ubereats')
                ? (custName.trim() ? `Uber Eats (${custName.trim()})` : '🛵 Uber Eats 外送')
                : ((orderType === 'foodpanda' || orderType === 'panda')
                    ? (custName.trim() ? `foodpanda (${custName.trim()})` : '🐼 熊貓外送')
                    : (custName.trim() || '現場外帶'))),
          paymentMethod: payMethodKey,
          paymentNote: paymentNote.trim(),
          transferLast5: paymentNote.trim(),
          remarks: paymentNote.trim() ? `【${payMethodLabel}註記: ${paymentNote.trim()}】` : "",
          cashier: cashierName || '店長 (Admin)'
        },
        total: finalTotal,
        type: orderType,
        table_number: orderType === 'dine-in' ? tableNumber : null,
        status: 'completed',
        payment_status: 'paid',
        created_at: new Date().toISOString()
      };

      try {
        const savedQueue = JSON.parse(localStorage.getItem(`offline_orders_queue`) || '[]');
        savedQueue.push(offlineOrder);
        localStorage.setItem(`offline_orders_queue`, JSON.stringify(savedQueue));
        setOfflineQueue(savedQueue);
      } catch (storageErr) {
        console.warn("Storage error for offline queue:", storageErr);
      }

      const fallbackPrintOrder = {
        ...offlineOrder,
        serialNum: fallbackSerial,
        paymentMethod: payMethodKey,
        paymentNote: paymentNote.trim(),
        transferLast5: paymentNote.trim(),
        cashReceived: received,
        changeAmount: received - finalTotal
      };

      if (isAutoPrintEnabledRef.current) {
        try {
          printReceipt(fallbackPrintOrder);
        } catch (e) {}
      }

      setLatestOrder(fallbackPrintOrder);
      setIsCheckoutModalOpen(false);
      setViewState('success');
    } finally {
      setIsSubmittingOrder(false);
    }
  };

  // Keyboard shortcut listener when Checkout Modal is active
  useEffect(() => {
    if (!isCheckoutModalOpen) return;

    const handleCheckoutKeyDown = (e) => {
      if (e.key === 'Escape') {
        setIsCheckoutModalOpen(false);
        return;
      }
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) {
        if (e.key === 'Enter') {
          e.preventDefault();
          handleCheckoutSubmit(e);
        }
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        handleCheckoutSubmit(e);
        return;
      }
      if (isCash) {
        if (/^[0-9]$/.test(e.key)) {
          setCashReceived(prev => {
            const next = prev + e.key;
            return next.length > 8 ? prev : next;
          });
        } else if (e.key === 'Backspace') {
          setCashReceived(prev => prev.slice(0, -1));
        }
      }
    };

    window.addEventListener('keydown', handleCheckoutKeyDown);
    return () => window.removeEventListener('keydown', handleCheckoutKeyDown);
  }, [isCheckoutModalOpen, isCash, finalTotal, cashReceived, isSubmittingOrder, cart]);

  // Reset screen for next customer
  const handleResetPos = () => {
    setCart([]);
    setCashReceived('');
    setOrderType(posDefaultOrderType);
    if (posPaymentMethods.length > 0) setSelectedPaymentMethod(posPaymentMethods[0]);
    setRemarks('');
    setCustName('');
    setTableNumber(null);
    setIsCheckoutModalOpen(false);
    setViewState('pos');
    setLatestOrder(null);
    setDiscountType('none');
    setDiscountValue(0);
    setSearchQuery('');
  };

  // Filter items by category and search query
  const filteredMenuItems = menuItems.filter(item => {
    const matchesCategory = item.category === activeCategory;
    const matchesSearch = item.name.toLowerCase().includes(searchQuery.toLowerCase().trim());
    return matchesCategory && matchesSearch;
  });

  if (closedDates.includes(getTodayLocalDate())) {
    return (
      <div style={{
        minHeight: '100vh',
        backgroundColor: 'var(--bg-body)',
        color: 'var(--text-main)',
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'center',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        padding: '20px'
      }}>
        <div style={{
          maxWidth: '460px',
          width: '100%',
          backgroundColor: 'var(--bg-card)',
          border: '1px solid var(--border)',
          borderRadius: '12px',
          padding: '40px 30px',
          textAlign: 'center',
          boxShadow: 'var(--shadow-lg)'
        }}>
          <span style={{ fontSize: '3rem' }}>🔒</span>
          <h2 style={{ fontSize: '1.2rem', fontWeight: '900', margin: '15px 0 8px 0', color: 'var(--text-main)' }}>
            今日收銀系統已結案鎖定
          </h2>
          <div style={{
            backgroundColor: 'rgba(16, 185, 129, 0.1)',
            border: '1px solid rgba(16, 185, 129, 0.3)',
            borderRadius: '8px',
            padding: '8px 12px',
            marginBottom: '16px',
            fontSize: '0.82rem',
            color: '#059669',
            fontWeight: 'bold'
          }}>
            🖨️ 本日日結對帳單 (Z-Report) 已發送列印
          </div>
          <p style={{ fontSize: '0.85rem', color: 'var(--text-muted)', lineHeight: '1.5', marginBottom: '24px' }}>
            今日 ({getTodayLocalDate()}) 已完成收店結帳。本 POS 系統已關閉服務並安全鎖定，直到明日才會自動解鎖恢復。
          </p>
          <div style={{ display: 'flex', gap: '10px' }}>
            <button 
              onClick={async () => {
                if (window.confirm("解鎖帳目後今日收銀功能將恢復營運。確定重新開店嗎？")) {
                  const todayStr = getTodayLocalDate();
                  const updated = closedDates.filter(d => d !== todayStr);
                  setClosedDates(updated);
                  localStorage.setItem(`${storeCode}_restaurant_closed_dates`, JSON.stringify(updated));
                  localStorage.setItem('restaurant_closed_dates', JSON.stringify(updated));
                  window.dispatchEvent(new Event('storage'));
                  setPrintPayload(null);

                  try {
                    const closedKey = 'SYSTEM_SETTING_CLOSED_DATES';
                    const { data: exist } = await supabase.from('menu_items').select('id, description').eq('name', closedKey);
                    if (exist && exist.length > 0) {
                      await supabase.from('menu_items').update({ description: JSON.stringify(updated) }).eq('name', closedKey);
                    }
                  } catch (e) {
                    console.warn("Failed to update closed dates on unlock:", e);
                  }

                  alert("🔓 已成功解鎖，今日 POS 收銀系統已恢復營運。");
                }
              }}
              style={{
                flex: 1,
                padding: '10px',
                fontSize: '0.8rem',
                borderRadius: '6px',
                border: '1px solid var(--border)',
                backgroundColor: 'var(--bg-body)',
                color: 'var(--text-main)',
                cursor: 'pointer',
                fontWeight: 'bold'
              }}
            >
              🔓 重開帳目
            </button>
            {onLogout && (
              <button 
                onClick={handleShiftLogoutOnly}
                style={{
                  flex: 1,
                  padding: '10px',
                  fontSize: '0.8rem',
                  borderRadius: '6px',
                  border: 'none',
                  backgroundColor: 'var(--primary)',
                  color: 'white',
                  cursor: 'pointer',
                  fontWeight: 'bold'
                }}
              >
                🚪 登出鎖定
              </button>
            )}
          </div>
        </div>
        {/* Direct Body Portal for Thermal Printing during Locked View */}
        <ThermalPrintPortal printPayload={printPayload} onClose={() => setPrintPayload(null)} />
      </div>
    );
  }

  return (
    <div style={{
      display: 'flex',
      flexDirection: 'column',
      height: '100vh',
      overflow: 'hidden',
      backgroundColor: 'var(--bg-body)',
      color: 'var(--text-main)',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      position: 'relative'
    }}>
      {/* 🔄 Shift Handover Modal (X-Report) */}
      {showShiftHandoverModal && (() => {
        const shiftData = getShiftHandoverData();
        return (
          <div style={{
            position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
            backgroundColor: 'rgba(0, 0, 0, 0.75)', backdropFilter: 'blur(5px)',
            display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 9999, padding: '20px'
          }}>
            <div style={{
              maxWidth: '440px', width: '100%', backgroundColor: 'var(--bg-card)',
              border: '2px solid #3b82f6', borderRadius: '16px', padding: '28px 24px',
              textAlign: 'left', boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.5)'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border)', paddingBottom: '10px', marginBottom: '16px' }}>
                <h3 style={{ margin: 0, fontSize: '1.2rem', fontWeight: 'bold', color: '#2563eb', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  🔄 員工換班結算 (X-Report)
                </h3>
                <button
                  onClick={() => setShowShiftHandoverModal(false)}
                  style={{ border: 'none', background: 'none', fontSize: '1.2rem', cursor: 'pointer', color: 'var(--text-muted)' }}
                >
                  ✕
                </button>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '0.88rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--text-muted)' }}>交班人員:</span>
                  <strong>{shiftData.cashierName}</strong>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--text-muted)' }}>開班時間:</span>
                  <span>{new Date(shiftData.loginTime).toLocaleTimeString('zh-TW', { hour12: false })}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--text-muted)' }}>當前時間:</span>
                  <span>{new Date().toLocaleTimeString('zh-TW', { hour12: false })}</span>
                </div>
                <div style={{ height: '1px', backgroundColor: 'var(--border)', margin: '4px 0' }} />

                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '1.05rem', fontWeight: 'bold', color: '#16a34a' }}>
                  <span>💰 當班營業總額:</span>
                  <span>NT$ {shiftData.totalRevenue.toLocaleString()}</span>
                </div>

                <div style={{
                  backgroundColor: 'rgba(22, 163, 74, 0.08)',
                  border: '1px solid #86efac',
                  borderRadius: '8px',
                  padding: '8px 12px',
                  marginTop: '4px',
                  marginBottom: '4px'
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '1.05rem', fontWeight: '900', color: '#15803d' }}>
                    <span>💵 錢櫃應有現金:</span>
                    <span>NT$ {(shiftData.cashRevenue || 0).toLocaleString()}</span>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: '#166534', marginTop: '2px' }}>
                    * 實點抽屜現金只需比對此金額 (已排除所有電支與外送)
                  </div>
                </div>

                <div style={{
                  backgroundColor: 'rgba(37, 99, 235, 0.05)',
                  border: '1px solid #bfdbfe',
                  borderRadius: '8px',
                  padding: '8px 12px',
                  marginBottom: '4px'
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.92rem', fontWeight: 'bold', color: '#1d4ed8' }}>
                    <span>⚡ 取代現金缺口合計:</span>
                    <span>NT$ {(shiftData.nonCashTotal || 0).toLocaleString()}</span>
                  </div>
                  {shiftData.linePayRevenue > 0 && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', paddingLeft: '8px', color: '#059669', marginTop: '2px' }}>
                      <span>• 🟢 LINE Pay:</span>
                      <span>NT$ {shiftData.linePayRevenue.toLocaleString()} ({shiftData.linePayCount || 0}筆)</span>
                    </div>
                  )}
                  {shiftData.twqrRevenue > 0 && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', paddingLeft: '8px', color: '#2563eb', marginTop: '2px' }}>
                      <span>• 🏦 TWQR/台灣Pay:</span>
                      <span>NT$ {shiftData.twqrRevenue.toLocaleString()} ({shiftData.twqrCount || 0}筆)</span>
                    </div>
                  )}
                  {shiftData.otherOnlineRevenue > 0 && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', paddingLeft: '8px', color: '#6366f1', marginTop: '2px' }}>
                      <span>• 💳 信用卡/其他電支:</span>
                      <span>NT$ {shiftData.otherOnlineRevenue.toLocaleString()} ({shiftData.otherOnlineCount || 0}筆)</span>
                    </div>
                  )}
                  {shiftData.uberRevenue > 0 && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', paddingLeft: '8px', color: '#06C167', marginTop: '2px', fontWeight: 'bold' }}>
                      <span>• 🛵 Uber Eats:</span>
                      <span>NT$ {shiftData.uberRevenue.toLocaleString()} ({shiftData.uberCount || 0}筆)</span>
                    </div>
                  )}
                  {shiftData.pandaRevenue > 0 && (
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', paddingLeft: '8px', color: '#d946ef', marginTop: '2px', fontWeight: 'bold' }}>
                      <span>• 🐼 foodpanda:</span>
                      <span>NT$ {shiftData.pandaRevenue.toLocaleString()} ({shiftData.pandaCount || 0}筆)</span>
                    </div>
                  )}
                  <div style={{ fontSize: '0.72rem', color: '#6b7280', marginTop: '4px' }}>
                    💡 總營收(${(shiftData.totalRevenue || 0).toLocaleString()}) - 電支外送缺口(${(shiftData.nonCashTotal || 0).toLocaleString()}) = 實收現金(${(shiftData.cashRevenue || 0).toLocaleString()})
                  </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 'bold' }}>
                  <span>🧾 成交訂單筆數:</span>
                  <span>{shiftData.orderCount} 筆 (內用 {shiftData.dineInCount} / 外帶 {shiftData.takeoutCount}{shiftData.uberCount > 0 ? ` / Uber ${shiftData.uberCount}` : ''})</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span style={{ color: 'var(--text-muted)' }}>平均客單價:</span>
                  <span>NT$ {shiftData.avgOrderValue}</span>
                </div>
              </div>

              <div style={{ marginTop: '20px', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                <button
                  type="button"
                  onClick={handlePrintShiftHandover}
                  style={{
                    height: '52px', fontSize: '1rem', fontWeight: 'bold',
                    backgroundColor: '#3b82f6', color: 'white', border: 'none',
                    borderRadius: '8px', cursor: 'pointer', display: 'flex',
                    alignItems: 'center', justifyContent: 'center', gap: '6px',
                    boxShadow: '0 4px 10px rgba(59, 130, 246, 0.3)'
                  }}
                >
                  🖨️ 列印交班小票
                </button>
                <button
                  type="button"
                  onClick={handleShiftLogoutOnly}
                  style={{
                    height: '52px', fontSize: '1rem', fontWeight: 'bold',
                    backgroundColor: '#2563eb', color: 'white', border: 'none',
                    borderRadius: '8px', cursor: 'pointer', display: 'flex',
                    alignItems: 'center', justifyContent: 'center', gap: '6px',
                    boxShadow: '0 4px 10px rgba(37, 99, 235, 0.3)'
                  }}
                >
                  🚪 換班登出
                </button>
              </div>
              <button
                type="button"
                onClick={() => setShowShiftHandoverModal(false)}
                style={{
                  width: '100%', marginTop: '10px', padding: '10px', fontSize: '0.85rem', fontWeight: 'bold',
                  backgroundColor: 'transparent', color: 'var(--text-muted)',
                  border: '1px solid var(--border)', borderRadius: '8px', cursor: 'pointer'
                }}
              >
                ✕ 關閉返回
              </button>
            </div>
          </div>
        );
      })()}

      {/* 🛵 Uber Eats Quick Launcher Modal */}
      {showUberModal && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.75)', backdropFilter: 'blur(5px)',
          display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 9999, padding: '20px'
        }}>
          <div style={{
            maxWidth: '460px', width: '100%', backgroundColor: 'var(--bg-card)',
            border: '2px solid #06C167', borderRadius: '16px', padding: '28px 24px',
            textAlign: 'left', boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.5)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border)', paddingBottom: '12px', marginBottom: '16px' }}>
              <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 'bold', color: '#06C167', display: 'flex', alignItems: 'center', gap: '8px' }}>
                🛵 Uber Eats 商家接單中心
              </h3>
              <button
                type="button"
                onClick={() => setShowUberModal(false)}
                style={{ border: 'none', background: 'none', fontSize: '1.2rem', cursor: 'pointer', color: 'var(--text-muted)' }}
              >
                ✕
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', fontSize: '0.9rem' }}>
              <div style={{
                backgroundColor: 'rgba(6, 193, 103, 0.08)',
                padding: '12px',
                borderRadius: '8px',
                border: '1px solid rgba(6, 193, 103, 0.25)'
              }}>
                <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: '4px' }}>🏪 接單前台登入帳號</div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                  <code style={{ fontSize: '0.95rem', fontWeight: 'bold', color: 'var(--text-main)' }}>apricot-149968@ubereats.com</code>
                  <button
                    type="button"
                    onClick={() => handleCopyText('apricot-149968@ubereats.com', '帳號')}
                    style={{
                      padding: '4px 10px',
                      fontSize: '0.78rem',
                      borderRadius: '6px',
                      border: '1px solid var(--border)',
                      backgroundColor: 'var(--bg-card)',
                      color: 'var(--text-main)',
                      cursor: 'pointer',
                      fontWeight: 'bold',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    📋 複製
                  </button>
                </div>
              </div>

              <div style={{
                backgroundColor: 'rgba(6, 193, 103, 0.08)',
                padding: '12px',
                borderRadius: '8px',
                border: '1px solid rgba(6, 193, 103, 0.25)'
              }}>
                <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: '4px' }}>🔑 接單前台密碼</div>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                  <code style={{ fontSize: '1.1rem', fontWeight: 'bold', letterSpacing: '1px', color: 'var(--text-main)' }}>6fae673b</code>
                  <button
                    type="button"
                    onClick={() => handleCopyText('6fae673b', '密碼')}
                    style={{
                      padding: '4px 10px',
                      fontSize: '0.78rem',
                      borderRadius: '6px',
                      border: '1px solid var(--border)',
                      backgroundColor: 'var(--bg-card)',
                      color: 'var(--text-main)',
                      cursor: 'pointer',
                      fontWeight: 'bold',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    📋 複製
                  </button>
                </div>
              </div>

              {/* 💡 自動登入教學提示 */}
              <div style={{
                backgroundColor: '#ecfdf5',
                border: '1px solid #a7f3d0',
                borderRadius: '8px',
                padding: '10px 12px',
                fontSize: '0.82rem',
                color: '#065f46',
                lineHeight: '1.5'
              }}>
                <div style={{ fontWeight: 'bold', marginBottom: '3px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span>💡</span>
                  <span>如何開啟後「自動登入」免再打密碼？</span>
                </div>
                <div>1. 點擊下方按鈕開啟 Uber 頁面，輸入帳號與密碼登入。</div>
                <div>2. 瀏覽器跳出提示時，務必點選<strong>「儲存密碼」</strong>並勾選<strong>「保持登入」</strong>。</div>
                <div>3. 平常<strong>請勿點「登出」</strong>，直接關閉分頁即可。未來每次點擊開啟，瀏覽器都會<strong>自動維持登入狀態，秒進訂單看板</strong>！</div>
              </div>

              {/* 🚀 開啟按鈕 (含一鍵複製密碼) */}
              <button
                type="button"
                onClick={() => {
                  try {
                    navigator.clipboard?.writeText('6fae673b');
                  } catch (e) {}
                  window.open('https://merchants.ubereats.com/orders', '_blank', 'noreferrer');
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px',
                  backgroundColor: '#06C167',
                  color: 'white',
                  border: 'none',
                  padding: '13px',
                  borderRadius: '10px',
                  fontWeight: 'bold',
                  fontSize: '1rem',
                  boxShadow: '0 4px 12px rgba(6, 193, 103, 0.35)',
                  cursor: 'pointer',
                  marginTop: '2px'
                }}
              >
                🚀 複製密碼並開啟 Uber 接單前台 (新分頁)
              </button>

              {/* 📌 免打字書籤工具 */}
              <div style={{
                backgroundColor: '#fffbeb',
                border: '1px solid #fde68a',
                borderRadius: '8px',
                padding: '10px 12px',
                fontSize: '0.78rem',
                color: '#92400e',
                lineHeight: '1.4'
              }}>
                <div style={{ fontWeight: 'bold', marginBottom: '3px' }}>📌 備用小工具：一鍵代填帳密書籤</div>
                <div style={{ marginBottom: '6px' }}>將下方黃色按鈕拖曳至瀏覽器書籤列，若偶爾被登出，在 Uber 登入頁點一下書籤即可自動代填：</div>
                <a
                  href="javascript:(function(){var a='apricot-149968@ubereats.com',p='6fae673b';var pi=document.querySelector('input[type=%22password%22]');if(pi){pi.value=p;pi.dispatchEvent(new Event('input',{bubbles:true}));var b=document.querySelector('button[type=%22submit%22]')||Array.from(document.querySelectorAll('button')).find(x=>x.innerText.includes('下一步')||x.innerText.includes('登入')||x.innerText.includes('Next'));if(b)b.click();return;}var ei=document.querySelector('input');if(ei){ei.value=a;ei.dispatchEvent(new Event('input',{bubbles:true}));var b=document.querySelector('button[type=%22submit%22]')||Array.from(document.querySelectorAll('button')).find(x=>x.innerText.includes('下一步')||x.innerText.includes('Next'));if(b)b.click();}})();"
                  onClick={(e) => { e.preventDefault(); alert('請按住此按鈕直接【拖曳到瀏覽器上方的書籤列】！在 Uber 登入頁點擊該書籤即可一秒代填帳密！'); }}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    padding: '5px 12px',
                    backgroundColor: '#f59e0b',
                    color: 'white',
                    borderRadius: '6px',
                    fontWeight: 'bold',
                    textDecoration: 'none',
                    cursor: 'grab',
                    fontSize: '0.76rem'
                  }}
                >
                  🏷️ 拖曳我到書籤列：【自動代填Uber帳密】
                </a>
              </div>

              <div style={{
                backgroundColor: 'var(--bg-body)',
                border: '1px solid var(--border)',
                borderRadius: '8px',
                padding: '12px',
                fontSize: '0.8rem',
                color: 'var(--text-muted)',
                lineHeight: '1.5'
              }}>
                <div style={{ fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '4px' }}>💡 POS 現場搭配說明：</div>
                <div>1. 於 Uber Eats 收到訂單後，收銀結帳請切換為 <strong style={{ color: '#06C167' }}>🛵 Uber Eats</strong> 單號類型。</div>
                <div>2. 單號自動編碼為 <strong>U-001</strong> 等專用序號，免收現並自動列印廚房單。</div>
                <div>3. 日結與換班報表將自動把 Uber Eats 營業額與抽屜現金完全分開，對帳零誤差。</div>
              </div>

              <button
                type="button"
                onClick={() => setShowUberModal(false)}
                style={{
                  width: '100%',
                  padding: '10px',
                  fontSize: '0.85rem',
                  fontWeight: 'bold',
                  backgroundColor: 'transparent',
                  color: 'var(--text-muted)',
                  border: '1px solid var(--border)',
                  borderRadius: '8px',
                  cursor: 'pointer'
                }}
              >
                關閉視窗
              </button>
            </div>
          </div>
        </div>
      )}

      {/* In-UI Kickout Full-Screen Overlay */}
      {kickoutState.isKickedOut && (
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.88)', backdropFilter: 'blur(8px)',
          display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 99999, padding: '20px'
        }}>
          <div style={{
            maxWidth: '400px', width: '100%', backgroundColor: 'var(--bg-card)',
            border: '2px solid #ef4444', borderRadius: '16px', padding: '36px 28px',
            textAlign: 'center', boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.7)'
          }}>
            <div style={{ fontSize: '3.5rem', marginBottom: '12px' }}>🔒</div>
            <h3 style={{ margin: '0 0 8px 0', fontSize: '1.3rem', fontWeight: '900', color: '#ef4444' }}>
              本機已被自動登出
            </h3>
            <p style={{ fontSize: '0.9rem', color: 'var(--text-muted)', lineHeight: '1.6', margin: '0 0 24px 0' }}>
              偵測到收銀系統已於其他裝置登入使用 (<strong style={{ color: 'var(--text-main)' }}>{kickoutState.user}</strong>)。<br />
              為確保收銀單號與帳目一致，本機已安全登出。
            </p>
            <button
              onClick={onLogout}
              style={{
                width: '100%', padding: '14px', fontSize: '0.95rem', fontWeight: 'bold',
                backgroundColor: '#ef4444', color: 'white', border: 'none',
                borderRadius: '8px', cursor: 'pointer', boxShadow: '0 4px 12px rgba(239, 68, 68, 0.4)'
              }}
            >
              🚪 返回登入畫面
            </button>
          </div>
        </div>
      )}
      {isPrintBlocked && (
        <div style={{
          backgroundColor: '#fee2e2',
          borderBottom: '1px solid #fca5a5',
          color: '#b91c1c',
          padding: '8px 24px',
          fontSize: '0.85rem',
          fontWeight: 'bold',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          zIndex: 100
        }}>
          <span>⚠️ 偵測到自動列印收據的彈出視窗被您的瀏覽器封鎖！請點擊瀏覽器網址列右側的彈出視窗圖示，並選擇「永遠允許此網站的彈出視窗」以啟動自動出單。</span>
          <button 
            onClick={() => setIsPrintBlocked(false)} 
            style={{ 
              background: 'none', 
              border: 'none', 
              color: '#b91c1c', 
              cursor: 'pointer', 
              fontWeight: 'bold',
              fontSize: '1rem',
              padding: '0 8px'
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* 🛎️ 新進線上點餐強制置中確認彈窗 (需現場人員手動按確定鍵確認知悉) */}
      {newOrderAlert && (
        <div style={{
          position: 'fixed',
          inset: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.72)',
          backdropFilter: 'blur(4px)',
          zIndex: 10000,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '16px'
        }}>
          <div style={{
            backgroundColor: '#ffffff',
            borderRadius: '20px',
            width: '100%',
            maxWidth: '520px',
            boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.45)',
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
            maxHeight: '92vh',
            border: '2px solid #ea580c'
          }}>
            {/* Header */}
            <div style={{
              background: 'linear-gradient(135deg, #ea580c 0%, #c2410c 100%)',
              color: 'white',
              padding: '18px 24px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                <div style={{
                  fontSize: '2rem',
                  backgroundColor: 'rgba(255, 255, 255, 0.22)',
                  width: '50px',
                  height: '50px',
                  borderRadius: '50%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
                  flexShrink: 0
                }}>
                  🔔
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.3rem', fontWeight: '900', letterSpacing: '0.5px' }}>
                    {newOrderAlert.type === 'dine-in' ? '收到新線上內用訂單！' : '收到新線上外帶自取訂單！'}
                  </h3>
                  <div style={{ fontSize: '0.85rem', opacity: 0.95, marginTop: '2px', fontWeight: '500' }}>
                    請現場人員核對單據並按下確定確認知悉
                  </div>
                </div>
              </div>
              <span style={{
                backgroundColor: 'white',
                color: '#c2410c',
                padding: '4px 12px',
                borderRadius: '20px',
                fontSize: '0.85rem',
                fontWeight: '900',
                whiteSpace: 'nowrap'
              }}>
                {newOrderAlert.type === 'dine-in' ? `內用 ${newOrderAlert.tableName || ''}桌` : '外帶自取'}
              </span>
            </div>

            {/* Scrollable Body */}
            <div style={{ padding: '20px 24px', overflowY: 'auto', flex: 1 }}>
              {/* Order Info Grid */}
              <div style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(2, 1fr)',
                gap: '12px',
                backgroundColor: '#f8fafc',
                padding: '14px 16px',
                borderRadius: '12px',
                border: '1px solid #e2e8f0',
                marginBottom: '16px'
              }}>
                <div>
                  <div style={{ fontSize: '0.75rem', color: '#64748b', fontWeight: 'bold' }}>訂單單號</div>
                  <div style={{ fontSize: '1.25rem', fontWeight: '900', color: '#0f172a', fontFamily: 'monospace' }}>
                    #{newOrderAlert.serialNum || newOrderAlert.order_number || '---'}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: '0.75rem', color: '#64748b', fontWeight: 'bold' }}>預約取餐 / 時間</div>
                  <div style={{ fontSize: '1.05rem', fontWeight: '900', color: '#ea580c' }}>
                    {newOrderAlert.pickupTime || newOrderAlert.time || '儘速取餐'}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: '0.75rem', color: '#64748b', fontWeight: 'bold' }}>顧客姓名</div>
                  <div style={{ fontSize: '0.95rem', fontWeight: 'bold', color: '#334155' }}>
                    {newOrderAlert.customerName || '顧客'}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: '0.75rem', color: '#64748b', fontWeight: 'bold' }}>聯絡電話</div>
                  <div style={{ fontSize: '0.95rem', fontWeight: 'bold', color: '#334155' }}>
                    {newOrderAlert.customerPhone || '未留電話'}
                  </div>
                </div>
              </div>

              {/* Items Detail */}
              <div style={{ marginBottom: '16px' }}>
                <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#475569', marginBottom: '8px', display: 'flex', justifyContent: 'space-between' }}>
                  <span>餐點明細內容</span>
                  <span>共 {(newOrderAlert.items || []).reduce((acc, i) => acc + (Number(i.quantity) || 1), 0)} 份餐點</span>
                </div>
                <div style={{
                  border: '1px solid #e2e8f0',
                  borderRadius: '12px',
                  backgroundColor: '#ffffff',
                  maxHeight: '180px',
                  overflowY: 'auto'
                }}>
                  {(newOrderAlert.items || []).map((item, idx) => (
                    <div key={idx} style={{
                      padding: '10px 14px',
                      borderBottom: idx === (newOrderAlert.items.length - 1) ? 'none' : '1px solid #f1f5f9',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'flex-start'
                    }}>
                      <div style={{ flex: 1, paddingRight: '8px' }}>
                        <div style={{ fontWeight: 'bold', fontSize: '0.95rem', color: '#1e293b' }}>
                          {item.name}
                        </div>
                        {item.specs && (
                          <div style={{ fontSize: '0.78rem', color: '#64748b', marginTop: '2px', backgroundColor: '#f1f5f9', padding: '2px 6px', borderRadius: '4px', display: 'inline-block' }}>
                            {Array.isArray(item.specs) ? item.specs.join(', ') : item.specs}
                          </div>
                        )}
                      </div>
                      <div style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <span style={{ fontWeight: '900', fontSize: '1rem', color: '#0f172a', marginRight: '12px' }}>
                          x{item.quantity || 1}
                        </span>
                        {item.price ? (
                          <span style={{ fontSize: '0.9rem', color: '#64748b', fontWeight: 'bold' }}>
                            NT$ {(Number(item.price) || 0) * (Number(item.quantity) || 1)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Remarks if any */}
              {newOrderAlert.remarks && String(newOrderAlert.remarks).trim() && (
                <div style={{
                  padding: '10px 14px',
                  backgroundColor: '#fffbeb',
                  border: '1px solid #fef3c7',
                  borderRadius: '10px',
                  marginBottom: '16px'
                }}>
                  <div style={{ fontSize: '0.78rem', fontWeight: 'bold', color: '#b45309' }}>顧客備註：</div>
                  <div style={{ fontSize: '0.9rem', fontWeight: 'bold', color: '#78350f', marginTop: '2px' }}>
                    {String(newOrderAlert.remarks).trim()}
                  </div>
                </div>
              )}

              {/* Summary Row */}
              <div style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '12px 16px',
                backgroundColor: '#f1f5f9',
                borderRadius: '12px'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '0.85rem', color: '#475569', fontWeight: 'bold' }}>列印狀態：</span>
                  <span style={{
                    fontSize: '0.78rem',
                    padding: '2px 8px',
                    borderRadius: '6px',
                    backgroundColor: isAutoPrintEnabled ? '#dcfce7' : '#fee2e2',
                    color: isAutoPrintEnabled ? '#15803d' : '#b91c1c',
                    fontWeight: 'bold'
                  }}>
                    {isAutoPrintEnabled ? '🖨️ 已自動送出出單' : '⚠️ 自動出單未開啟'}
                  </span>
                </div>
                <div style={{ textAlign: 'right' }}>
                  <span style={{ fontSize: '0.85rem', color: '#64748b', fontWeight: 'bold', marginRight: '8px' }}>應收總額</span>
                  <span style={{ fontSize: '1.4rem', fontWeight: '900', color: '#ea580c' }}>
                    NT$ {newOrderAlert.total}
                  </span>
                </div>
              </div>
            </div>

            {/* Modal Action Buttons */}
            <div style={{
              padding: '16px 24px',
              backgroundColor: '#fafafa',
              borderTop: '1px solid #f1f5f9',
              display: 'flex',
              gap: '12px'
            }}>
              <button
                type="button"
                onClick={() => {
                  printReceipt(newOrderAlert);
                }}
                style={{
                  padding: '14px 18px',
                  backgroundColor: '#ffffff',
                  color: '#334155',
                  border: '1px solid #cbd5e1',
                  borderRadius: '12px',
                  fontSize: '0.95rem',
                  fontWeight: 'bold',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  boxShadow: '0 1px 2px rgba(0,0,0,0.05)',
                  whiteSpace: 'nowrap'
                }}
                title="重新補印一張小白單"
              >
                🖨️ 補印單據
              </button>
              <button
                type="button"
                onClick={() => handleAcknowledgeOrderAlert(true)}
                style={{
                  flex: 1,
                  padding: '14px 20px',
                  backgroundColor: '#16a34a',
                  color: 'white',
                  border: 'none',
                  borderRadius: '12px',
                  fontSize: '1.1rem',
                  fontWeight: '900',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px',
                  boxShadow: '0 4px 14px rgba(22, 163, 74, 0.4)',
                  transition: 'background-color 0.15s ease'
                }}
              >
                🖨️ ✅ 我知道了，確認接單並出單 (確定)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Top Header */}
      <header style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        padding: '10px 20px',
        backgroundColor: 'var(--bg-card)',
        borderBottom: '1px solid var(--border)',
        boxShadow: 'var(--shadow-sm)',
        zIndex: 10,
        gap: '12px'
      }}>
        {/* Left: Brand Title & Offline Status */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 'fit-content' }}>
          <span style={{ fontSize: '1.4rem' }}>💵</span>
          <h1 style={{ fontSize: '1.05rem', fontWeight: 'bold', margin: 0, whiteSpace: 'nowrap' }}>
            {storeName} 現場收銀 (POS)
          </h1>
          {!isOnline && (
            <div style={{
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              padding: '3px 8px',
              borderRadius: '20px',
              backgroundColor: '#fee2e2',
              border: '1px solid #ef4444',
              color: '#b91c1c',
              fontSize: '0.75rem',
              fontWeight: '900'
            }}>
              📶 離線模式 {offlineQueue.length > 0 ? `(${offlineQueue.length})` : ''}
            </div>
          )}
        </div>

        {/* Right: Actions Toolbar (Grouped into Store Operations & System Settings) */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {/* ======================================================== */}
          {/* GROUP 1: 開店與營運功能 (Store Operations)                */}
          {/* ======================================================== */}

          {/* 1. Store Open Toggle (今日開店 / 營業中) */}
          <button
            type="button"
            onClick={handleToggleStoreOpen}
            style={{
              height: '36px',
              padding: '0 12px',
              fontSize: '0.82rem',
              borderRadius: '6px',
              border: isStoreOpenToday ? '1px solid #10b981' : '1px solid #ea580c',
              backgroundColor: isStoreOpenToday ? 'rgba(16, 185, 129, 0.12)' : '#ea580c',
              color: isStoreOpenToday ? '#059669' : 'white',
              cursor: 'pointer',
              fontWeight: '900',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap'
            }}
            title="點擊切換今日開店狀態（開放或關閉顧客線上點餐）"
          >
            {isStoreOpenToday ? '🟢 營業中' : '🛎️ 今日開店'}
          </button>

          {/* 2. Sold-out Management (沽清/售完) */}
          <button
            type="button"
            onClick={() => setIsManagingSoldOut(!isManagingSoldOut)}
            style={{
              height: '36px',
              padding: '0 12px',
              fontSize: '0.82rem',
              borderRadius: '6px',
              border: isManagingSoldOut ? '2px solid #ea580c' : '1px solid var(--border)',
              backgroundColor: isManagingSoldOut ? '#ea580c' : 'var(--bg-body)',
              color: isManagingSoldOut ? 'white' : 'var(--text-main)',
              cursor: 'pointer',
              fontWeight: 'bold',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap'
            }}
            title="點擊進入沽清模式，可直接在菜單卡片上點擊將品項標記為售完"
          >
            ⚡ {isManagingSoldOut ? '結束沽清' : '沽清/售完'}
          </button>

          {/* 🖨️ 出單機連線與自動出單狀態標章 (醒目顯示於頂部) */}
          <button
            type="button"
            onClick={() => {
              const nextVal = !isAutoPrintEnabled;
              setIsAutoPrintEnabled(nextVal);
              isAutoPrintEnabledRef.current = nextVal;
              localStorage.setItem('is_auto_print_enabled', String(nextVal));
            }}
            style={{
              height: '36px',
              padding: '0 10px',
              fontSize: '0.82rem',
              borderRadius: '6px',
              border: isAutoPrintEnabled ? '1px solid #16a34a' : '1px solid #d97706',
              backgroundColor: isAutoPrintEnabled ? 'rgba(22, 163, 74, 0.12)' : 'rgba(217, 119, 6, 0.12)',
              color: isAutoPrintEnabled ? '#15803d' : '#b45309',
              cursor: 'pointer',
              fontWeight: 'bold',
              display: 'flex',
              alignItems: 'center',
              gap: '5px',
              whiteSpace: 'nowrap'
            }}
            title="出單機狀態：點擊可快速切換自動出單（開啟：新單/結帳自動送印；關閉：手動列印）"
          >
            <span>🖨️</span>
            <span>{isAutoPrintEnabled ? '出單機: 🟢 自動出單' : '出單機: 🟡 手動出單'}</span>
          </button>

          {/* 🔄 一鍵重新整理頁面按鈕（全螢幕 POS 免重啟程式即可載入最新版與同步資料） */}
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              height: '36px',
              padding: '0 10px',
              fontSize: '0.82rem',
              borderRadius: '6px',
              border: '1px solid var(--border)',
              backgroundColor: 'var(--bg-body)',
              color: 'var(--text-main)',
              cursor: 'pointer',
              fontWeight: 'bold',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap'
            }}
            title="重新整理 POS 畫面並載入最新版本（不需關閉重啟程式）"
          >
            <span>🔄</span>
            <span>重新整理</span>
          </button>

          {/* ⚠️ 今日待出單/未列印提醒與一鍵補印按鈕 (若今日有未出單之訂單時醒目顯示) */}
          {unprintedOrdersList.length > 0 && (
            <button
              type="button"
              disabled={isReprinting}
              onClick={handleBatchReprintUnprinted}
              style={{
                height: '36px',
                padding: '0 10px',
                fontSize: '0.8rem',
                borderRadius: '6px',
                border: '1px solid #ea580c',
                backgroundColor: '#ffedd5',
                color: '#c2410c',
                cursor: isReprinting ? 'wait' : 'pointer',
                fontWeight: '900',
                display: 'flex',
                alignItems: 'center',
                gap: '5px',
                whiteSpace: 'nowrap',
                boxShadow: '0 2px 6px rgba(234, 88, 12, 0.25)'
              }}
              title="今日有未出單單據！點擊可依序一鍵補印全部未出單單據"
            >
              <span>⚠️</span>
              <span>{isReprinting ? '補印中...' : `待出單 (${unprintedOrdersList.length}) 點擊補印`}</span>
            </button>
          )}

          {/* 3. Uber Eats Quick Launcher */}
          <button
            type="button"
            onClick={() => setShowUberModal(true)}
            style={{
              height: '36px',
              padding: '0 12px',
              fontSize: '0.82rem',
              borderRadius: '6px',
              border: '1px solid #06C167',
              backgroundColor: 'rgba(6, 193, 103, 0.12)',
              color: '#06C167',
              cursor: 'pointer',
              fontWeight: '900',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap',
              boxShadow: '0 2px 6px rgba(6, 193, 103, 0.2)'
            }}
            title="開啟 Uber Eats 商家接單中心與前台登入資訊"
          >
            🛵 Uber Eats
          </button>

          {/* 4. Shift Handover (換班交接) */}
          <button
            type="button"
            onClick={() => setShowShiftHandoverModal(true)}
            style={{
              height: '36px',
              padding: '0 12px',
              fontSize: '0.82rem',
              borderRadius: '6px',
              border: '1px solid #2563eb',
              backgroundColor: 'rgba(37, 99, 235, 0.08)',
              color: '#2563eb',
              cursor: 'pointer',
              fontWeight: 'bold',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap'
            }}
            title="列印當班對帳單 (X-Report) 並交接現金給下一班人員"
          >
            🔄 換班交接
          </button>

          {/* Reconcile Delivery Orders (外送帳單重新核對) */}
          <button
            type="button"
            onClick={async () => {
              try {
                const todayStr = getTodayLocalDate();
                const todayStartISO = new Date(`${todayStr}T00:00:00+08:00`).toISOString();
                const { data: todayOrders } = await supabase
                  .from('orders')
                  .select('*')
                  .gte('created_at', todayStartISO)
                  .order('id', { ascending: false })
                  .limit(100);
                const deliveryOrders = (todayOrders || []).filter(o => o.type === 'uber' || o.type === 'panda' || o.order_number?.startsWith('U-') || o.order_number?.startsWith('P-'));
                fetchOrders();
                alert(`✅ 今日外送帳單已重新整理！\n目前已同步 ${deliveryOrders.length} 筆今日外送單據 (Uber Eats / Foodpanda)。\n系統每日 13:00 收店時亦會自動執行全單改單與退款核帳更新。`);
              } catch (e) {
                alert("核對外送帳單失敗: " + e.message);
              }
            }}
            style={{
              height: '36px',
              padding: '0 10px',
              fontSize: '0.82rem',
              borderRadius: '6px',
              border: '1px solid #0284c7',
              backgroundColor: 'rgba(2, 132, 199, 0.1)',
              color: '#0284c7',
              cursor: 'pointer',
              fontWeight: '900',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap'
            }}
            title="重新抓取並核對今日最新外送單據 (Uber Eats & Foodpanda)"
          >
            🔄 核對外送
          </button>

          {/* 5. Daily Closing (今日打烊收店) */}
          <button
            type="button"
            onClick={handleDailyClosingAndLock}
            style={{
              height: '36px',
              padding: '0 12px',
              fontSize: '0.82rem',
              borderRadius: '6px',
              border: '1px solid #ef4444',
              backgroundColor: 'rgba(239, 68, 68, 0.1)',
              color: '#ef4444',
              cursor: 'pointer',
              fontWeight: '900',
              display: 'flex',
              alignItems: 'center',
              gap: '4px',
              whiteSpace: 'nowrap'
            }}
            title="列印日結單 (Z-Report)，關閉線上點餐並鎖定收銀帳目"
          >
            🏁 今日打烊收店
          </button>

          {/* Restock Alert (補貨提醒 - 缺貨時顯示) */}
          {watchedLowStockItems.length > 0 && (
            <button
              type="button"
              onClick={() => setShowStockAlertModal(true)}
              style={{
                height: '36px',
                padding: '0 10px',
                fontSize: '0.78rem',
                borderRadius: '6px',
                border: '1px solid #ef4444',
                backgroundColor: '#fee2e2',
                color: '#b91c1c',
                fontWeight: 'bold',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
                whiteSpace: 'nowrap'
              }}
              title="點擊查看缺貨與偏低之關注項目"
            >
              ⚠️ 補貨 ({watchedLowStockItems.length})
            </button>
          )}

          {/* 區隔線 (Divider) */}
          <div style={{ width: '1px', height: '22px', backgroundColor: 'var(--border)', margin: '0 4px' }} />

          {/* ======================================================== */}
          {/* GROUP 2: 系統設定功能 (System Settings Dropdown)           */}
          {/* ======================================================== */}
          <div style={{ position: 'relative' }} ref={settingsMenuRef}>
            <button
              type="button"
              onClick={() => setShowSystemSettingsMenu(!showSystemSettingsMenu)}
              style={{
                height: '36px',
                padding: '0 12px',
                fontSize: '0.82rem',
                borderRadius: '6px',
                border: showSystemSettingsMenu ? '1px solid var(--primary)' : '1px solid var(--border)',
                backgroundColor: showSystemSettingsMenu ? 'rgba(234, 88, 12, 0.1)' : 'var(--bg-body)',
                color: showSystemSettingsMenu ? 'var(--primary)' : 'var(--text-main)',
                cursor: 'pointer',
                fontWeight: 'bold',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                whiteSpace: 'nowrap'
              }}
              title="開啟系統設定選單（自動出單、語音播報、POS與列印進階設定、登出）"
            >
              <span>⚙️ 系統設定</span>
              <span style={{ fontSize: '0.72rem', display: 'flex', alignItems: 'center', gap: '3px', opacity: 0.85 }}>
                {isAutoPrintEnabled && <span title="自動出單已開啟">🖨️</span>}
                {isVoiceAnnounceEnabled ? <span title="語音提醒已開啟">🔊</span> : <span title="語音已靜音">🔇</span>}
              </span>
              <span style={{ fontSize: '0.75rem', transform: showSystemSettingsMenu ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s ease' }}>▾</span>
            </button>

            {/* System Settings Dropdown Popover */}
            {showSystemSettingsMenu && (
              <div style={{
                position: 'absolute',
                top: 'calc(100% + 6px)',
                right: 0,
                width: '280px',
                backgroundColor: 'var(--bg-card)',
                borderRadius: '10px',
                border: '1px solid var(--border)',
                boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.2), 0 8px 10px -6px rgba(0, 0, 0, 0.1)',
                padding: '12px',
                zIndex: 100,
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
                textAlign: 'left'
              }}>
                <div style={{
                  fontSize: '0.82rem',
                  fontWeight: 'bold',
                  color: 'var(--text-muted)',
                  paddingBottom: '6px',
                  borderBottom: '1px solid var(--border)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center'
                }}>
                  <span>⚙️ 系統與設備設定</span>
                  <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>點擊快速切換</span>
                </div>

                {/* 1. Quick Auto-Print Toggle */}
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '6px 8px',
                  borderRadius: '6px',
                  backgroundColor: isAutoPrintEnabled ? 'rgba(22, 163, 74, 0.08)' : 'var(--bg-body)',
                  border: isAutoPrintEnabled ? '1px solid rgba(22, 163, 74, 0.2)' : '1px solid var(--border)'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span style={{ fontSize: '1rem' }}>🖨️</span>
                    <div>
                      <div style={{ fontSize: '0.82rem', fontWeight: 'bold', color: 'var(--text-main)' }}>自動出單</div>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{isAutoPrintEnabled ? '新單即時出單' : '手動列印'}</div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const nextVal = !isAutoPrintEnabled;
                      setIsAutoPrintEnabled(nextVal);
                      isAutoPrintEnabledRef.current = nextVal;
                      localStorage.setItem('is_auto_print_enabled', String(nextVal));
                    }}
                    style={{
                      padding: '4px 10px',
                      fontSize: '0.78rem',
                      borderRadius: '6px',
                      border: isAutoPrintEnabled ? '1px solid #16a34a' : '1px solid var(--border)',
                      backgroundColor: isAutoPrintEnabled ? '#16a34a' : 'var(--bg-card)',
                      color: isAutoPrintEnabled ? 'white' : 'var(--text-muted)',
                      cursor: 'pointer',
                      fontWeight: 'bold'
                    }}
                  >
                    {isAutoPrintEnabled ? '已開啟' : '已關閉'}
                  </button>
                </div>

                {/* 🧪 出單機測試列印 */}
                <button
                  type="button"
                  onClick={handleTestPrint}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '7px 10px',
                    borderRadius: '6px',
                    border: '1px solid var(--border)',
                    backgroundColor: 'var(--bg-body)',
                    color: 'var(--text-main)',
                    fontSize: '0.8rem',
                    fontWeight: 'bold',
                    cursor: 'pointer',
                    width: '100%',
                    textAlign: 'left'
                  }}
                  title="點擊吐出一張測試單，以驗證出單機硬體連線、紙捲與切刀"
                >
                  <span>🧪</span>
                  <div style={{ flex: 1 }}>
                    <div>測試出單機 (列印測試單)</div>
                    <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', fontWeight: 'normal' }}>
                      驗證出單機開機、通訊與切刀狀態
                    </div>
                  </div>
                </button>

                {/* ⚠️ 補印今日未列印單據 (若有) */}
                {unprintedOrdersList.length > 0 && (
                  <button
                    type="button"
                    disabled={isReprinting}
                    onClick={handleBatchReprintUnprinted}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '7px 10px',
                      borderRadius: '6px',
                      border: '1px solid #ea580c',
                      backgroundColor: '#ffedd5',
                      color: '#c2410c',
                      fontSize: '0.8rem',
                      fontWeight: 'bold',
                      cursor: isReprinting ? 'wait' : 'pointer',
                      width: '100%',
                      textAlign: 'left'
                    }}
                  >
                    <span>⚠️</span>
                    <div style={{ flex: 1 }}>
                      <div>{isReprinting ? '補印中...' : `一鍵補印未出單 (${unprintedOrdersList.length}筆)`}</div>
                      <div style={{ fontSize: '0.68rem', color: '#c2410c', fontWeight: 'normal' }}>
                        補印剛才未吐出之訂單
                      </div>
                    </div>
                  </button>
                )}

                {/* 2. Quick Sound Alert & Voice Toggle */}
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '6px 8px',
                  borderRadius: '6px',
                  backgroundColor: isVoiceAnnounceEnabled ? 'rgba(59, 130, 246, 0.08)' : 'var(--bg-body)',
                  border: isVoiceAnnounceEnabled ? '1px solid rgba(59, 130, 246, 0.2)' : '1px solid var(--border)'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span style={{ fontSize: '1rem' }}>{isVoiceAnnounceEnabled ? '🔊' : '🔇'}</span>
                    <div>
                      <div style={{ fontSize: '0.82rem', fontWeight: 'bold', color: 'var(--text-main)' }}>語音提醒</div>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{isVoiceAnnounceEnabled ? '叮咚與報單' : '完全靜音'}</div>
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '4px' }}>
                    {isVoiceAnnounceEnabled && (
                      <button
                        type="button"
                        onClick={testVoiceAnnouncement}
                        style={{
                          padding: '4px 8px',
                          fontSize: '0.75rem',
                          borderRadius: '6px',
                          border: '1px solid var(--border)',
                          backgroundColor: 'var(--bg-card)',
                          color: 'var(--text-muted)',
                          cursor: 'pointer',
                          fontWeight: 'bold'
                        }}
                        title="測試語音效果"
                      >
                        測試
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        const nextVal = !isVoiceAnnounceEnabled;
                        setIsVoiceAnnounceEnabled(nextVal);
                        isVoiceAnnounceEnabledRef.current = nextVal;
                        localStorage.setItem('is_voice_announce_enabled', String(nextVal));
                        if (!nextVal && typeof window !== 'undefined' && 'speechSynthesis' in window) {
                          try { window.speechSynthesis.cancel(); } catch (e) {}
                        }
                      }}
                      style={{
                        padding: '4px 10px',
                        fontSize: '0.78rem',
                        borderRadius: '6px',
                        border: isVoiceAnnounceEnabled ? '1px solid #3b82f6' : '1px solid var(--border)',
                        backgroundColor: isVoiceAnnounceEnabled ? '#3b82f6' : 'var(--bg-card)',
                        color: isVoiceAnnounceEnabled ? 'white' : 'var(--text-muted)',
                        cursor: 'pointer',
                        fontWeight: 'bold'
                      }}
                    >
                      {isVoiceAnnounceEnabled ? '已開啟' : '靜音'}
                    </button>
                  </div>
                </div>

                {/* 3. Detailed POS Settings Modal Launcher */}
                <button
                  type="button"
                  onClick={() => {
                    setShowSystemSettingsMenu(false);
                    setShowPosSettingsModal(true);
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: '1px solid var(--border)',
                    backgroundColor: 'var(--bg-body)',
                    color: 'var(--text-main)',
                    fontSize: '0.82rem',
                    fontWeight: 'bold',
                    cursor: 'pointer',
                    width: '100%',
                    textAlign: 'left'
                  }}
                  title="開啟完整的 POS 功能與列印進階設定"
                >
                  <span>⚙️</span>
                  <div style={{ flex: 1 }}>
                    <div>POS與列印詳細設定...</div>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: 'normal' }}>
                      備餐切單、秤重單位、字體縮放
                    </div>
                  </div>
                  <span style={{ fontSize: '0.85rem', color: 'var(--text-muted)' }}>›</span>
                </button>

                {/* Divider */}
                <div style={{ height: '1px', backgroundColor: 'var(--border)', margin: '2px 0' }} />

                {/* 4. Logout Action */}
                <button
                  type="button"
                  onClick={async () => {
                    setShowSystemSettingsMenu(false);
                    try {
                      const sessionKey = prefixNameForStore('SYSTEM_SETTING_ACTIVE_POS_SESSION', storeCode);
                      await supabase.from('menu_items').update({ description: JSON.stringify({ user: '', sessionId: '', lastActive: 0 }) }).eq('name', sessionKey);
                    } catch (e) {}
                    onLogout();
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: '1px solid #fee2e2',
                    backgroundColor: '#fef2f2',
                    color: '#dc2626',
                    fontSize: '0.82rem',
                    fontWeight: 'bold',
                    cursor: 'pointer',
                    width: '100%'
                  }}
                  title="安全登出當前 POS 收銀系統"
                >
                  🔒 登出收銀系統
                </button>
              </div>
            )}
          </div>
        </div>
      </header>



      {/* ⚖️ Weight & Scale Keypad Modal (按斤/秤重計價專用面板) */}
      {showWeightPromptModal && activeWeightItem && (() => {
        const unit = activeWeightItem.unit || weightConfig.weightUnit || '斤';
        const price = Number(activeWeightItem.price || 0);
        const gross = parseFloat(inputGrossWeight) || 0;
        const tare = parseFloat(inputTareWeight) || 0;
        const net = Math.max(0, gross - tare);
        const rawAmount = net * price;

        let calculatedAmount = rawAmount;
        if (weightConfig.roundingMode === 'floor') {
          calculatedAmount = Math.floor(rawAmount);
        } else if (weightConfig.roundingMode === 'floor5') {
          calculatedAmount = Math.floor(rawAmount / 5) * 5;
        } else if (weightConfig.roundingMode === 'none') {
          calculatedAmount = Math.round(rawAmount * 10) / 10;
        } else {
          calculatedAmount = Math.round(rawAmount);
        }

        const finalAmount = Math.max(0, calculatedAmount - weightDiscount);

        const handleAddWeightToCart = () => {
          if (net <= 0) {
            alert("請先輸入有效重量！");
            return;
          }

          const specDetails = [
            `${net.toFixed(2).replace(/\.00$/, '')} ${unit} (@ NT$ ${price}/${unit})`
          ];
          if (tare > 0) specDetails.push(`扣皮重 ${tare} ${unit}`);
          if (weightDiscount > 0) specDetails.push(`抹零優惠 -NT$ ${weightDiscount}`);
          if (weightItemNotes) specDetails.push(weightItemNotes);

          const cartItem = {
            cartId: `${activeWeightItem.id}-${Date.now()}`,
            id: activeWeightItem.id,
            name: activeWeightItem.name,
            basePrice: price,
            itemPrice: finalAmount,
            totalPrice: finalAmount,
            quantity: 1,
            pricing_mode: 'weight',
            weight: net,
            unit,
            specs: specDetails,
            image: activeWeightItem.image
          };

          setCart([...cart, cartItem]);
          setShowWeightPromptModal(false);
        };

        const handleNumKey = (val) => {
          if (val === 'C') {
            setInputGrossWeight('');
          } else if (val === '⌫') {
            setInputGrossWeight(prev => prev.slice(0, -1));
          } else if (val === '.') {
            if (!inputGrossWeight.includes('.')) {
              setInputGrossWeight(prev => (prev ? prev + '.' : '0.'));
            }
          } else {
            setInputGrossWeight(prev => prev + val);
          }
        };

        return (
          <div style={{
            position: 'fixed',
            top: 0, left: 0, right: 0, bottom: 0,
            backgroundColor: 'rgba(0, 0, 0, 0.75)',
            zIndex: 99999,
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            padding: '20px',
            backdropFilter: 'blur(4px)'
          }}>
            <div style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '16px',
              padding: '24px',
              maxWidth: '520px',
              width: '100%',
              boxShadow: 'var(--shadow-xl)',
              border: '2px solid var(--primary)',
              animation: 'fadeIn 0.2s ease'
            }}>
              {/* Header */}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', borderBottom: '1px solid var(--border)', paddingBottom: '10px' }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '900', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '8px' }}>
                    ⚖️ {activeWeightItem.name}
                  </h3>
                  <div style={{ fontSize: '0.85rem', color: 'var(--primary)', fontWeight: 'bold', marginTop: '2px' }}>
                    單價：NT$ {price} / {unit}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowWeightPromptModal(false)}
                  style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: '1.4rem', cursor: 'pointer' }}
                >
                  ✕
                </button>
              </div>

              {/* Weight Presets */}
              <div style={{ marginBottom: '14px' }}>
                <div style={{ fontSize: '0.78rem', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '6px' }}>
                  ⚡ 快捷重量鍵 (可於設定中自訂)：
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: '6px' }}>
                  {(weightConfig.quickWeightPresets || [0.5, 1, 1.5, 2, 3, 5]).map(w => (
                    <button
                      key={w}
                      type="button"
                      onClick={() => setInputGrossWeight(String(w))}
                      style={{
                        padding: '8px 2px',
                        fontSize: '0.82rem',
                        fontWeight: 'bold',
                        borderRadius: '6px',
                        border: gross === w ? '2px solid #ea580c' : '1px solid var(--border)',
                        backgroundColor: gross === w ? '#ea580c' : 'var(--bg-body)',
                        color: gross === w ? 'white' : 'var(--text-main)',
                        cursor: 'pointer',
                        textAlign: 'center'
                      }}
                    >
                      {w} {unit}
                    </button>
                  ))}
                </div>
              </div>

              {/* Weight Display & Keypad Grid */}
              <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr', gap: '16px', marginBottom: '16px' }}>
                {/* Left: Input values & summary */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.78rem', color: 'var(--text-muted)', fontWeight: 'bold', marginBottom: '4px' }}>
                      秤重重量 ({unit}):
                    </label>
                    <input
                      type="number"
                      step="0.01"
                      value={inputGrossWeight}
                      onChange={(e) => setInputGrossWeight(e.target.value)}
                      placeholder="0.00"
                      style={{
                        width: '100%',
                        padding: '10px',
                        fontSize: '1.4rem',
                        fontWeight: '900',
                        textAlign: 'right',
                        borderRadius: '8px',
                        border: '2px solid #10b981',
                        backgroundColor: 'var(--bg-body)',
                        color: 'var(--text-main)'
                      }}
                    />
                  </div>

                  {/* Tare / 去皮重 */}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>扣籃/皮重:</span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                      <input
                        type="number"
                        step="0.01"
                        value={inputTareWeight}
                        onChange={(e) => setInputTareWeight(e.target.value)}
                        style={{ width: '65px', padding: '4px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', textAlign: 'right', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)' }}
                      />
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{unit}</span>
                    </div>
                  </div>

                  {/* Quick Rounding / 抹零折扣 */}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                    <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>抹零優惠:</span>
                    <div style={{ display: 'flex', gap: '4px' }}>
                      <button
                        type="button"
                        onClick={() => {
                          const mod = calculatedAmount % 5;
                          setWeightDiscount(mod);
                        }}
                        style={{ padding: '3px 6px', fontSize: '0.72rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', cursor: 'pointer' }}
                      >
                        抹至5元
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const mod = calculatedAmount % 10;
                          setWeightDiscount(mod);
                        }}
                        style={{ padding: '3px 6px', fontSize: '0.72rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', cursor: 'pointer' }}
                      >
                        抹至10元
                      </button>
                      {weightDiscount > 0 && (
                        <button
                          type="button"
                          onClick={() => setWeightDiscount(0)}
                          style={{ padding: '3px 6px', fontSize: '0.72rem', borderRadius: '4px', border: '1px solid #ef4444', color: '#ef4444', backgroundColor: 'transparent', cursor: 'pointer' }}
                        >
                          不抹零
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Note */}
                  <input
                    type="text"
                    value={weightItemNotes}
                    onChange={(e) => setWeightItemNotes(e.target.value)}
                    placeholder="備註 (例: 削皮/現切/微熟)"
                    style={{ padding: '6px 8px', fontSize: '0.78rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)' }}
                  />
                </div>

                {/* Right: Numeric Keypad */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '6px' }}>
                  {['7', '8', '9', '4', '5', '6', '1', '2', '3', '0', '.', '⌫'].map(k => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => handleNumKey(k)}
                      style={{
                        padding: '12px 0',
                        fontSize: '1.1rem',
                        fontWeight: 'bold',
                        borderRadius: '8px',
                        border: '1px solid var(--border)',
                        backgroundColor: k === '⌫' ? '#fee2e2' : 'var(--bg-body)',
                        color: k === '⌫' ? '#b91c1c' : 'var(--text-main)',
                        cursor: 'pointer'
                      }}
                    >
                      {k}
                    </button>
                  ))}
                </div>
              </div>

              {/* Total Calculation Display Card */}
              <div style={{
                padding: '14px',
                borderRadius: '10px',
                backgroundColor: 'rgba(234, 88, 12, 0.08)',
                border: '1px solid rgba(234, 88, 12, 0.3)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: '16px'
              }}>
                <div>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                    淨重：<strong>{net.toFixed(2).replace(/\.00$/, '')} {unit}</strong> × NT$ {price}/{unit}
                  </div>
                  {weightDiscount > 0 && (
                    <div style={{ fontSize: '0.75rem', color: '#16a34a', fontWeight: 'bold' }}>
                      抹零優惠：-NT$ {weightDiscount}
                    </div>
                  )}
                </div>
                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>應收金額</div>
                  <div style={{ fontSize: '1.5rem', fontWeight: '900', color: 'var(--primary)' }}>
                    NT$ {finalAmount.toLocaleString()}
                  </div>
                </div>
              </div>

              {/* Confirm Buttons */}
              <div style={{ display: 'flex', gap: '10px' }}>
                <button
                  type="button"
                  onClick={handleAddWeightToCart}
                  style={{
                    flex: 2,
                    padding: '14px',
                    fontSize: '1.05rem',
                    fontWeight: '900',
                    backgroundColor: '#10b981',
                    color: 'white',
                    border: 'none',
                    borderRadius: '10px',
                    cursor: 'pointer',
                    boxShadow: '0 4px 12px rgba(16, 185, 129, 0.3)'
                  }}
                >
                  ➕ 確認加入結帳 (NT$ {finalAmount.toLocaleString()})
                </button>
                <button
                  type="button"
                  onClick={() => setShowWeightPromptModal(false)}
                  style={{
                    flex: 1,
                    padding: '14px',
                    fontSize: '0.9rem',
                    fontWeight: 'bold',
                    backgroundColor: 'var(--bg-body)',
                    color: 'var(--text-muted)',
                    border: '1px solid var(--border)',
                    borderRadius: '10px',
                    cursor: 'pointer'
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 🛎️ Daily Store Opening Prompt Modal */}
      {showDailyOpenPromptModal && !isStoreOpenToday && (
        <div style={{
          position: 'fixed',
          top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.75)',
          zIndex: 99999,
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          padding: '20px',
          backdropFilter: 'blur(4px)'
        }}>
          <div style={{
            backgroundColor: 'var(--bg-card)',
            borderRadius: '16px',
            padding: '32px 28px',
            maxWidth: '480px',
            width: '100%',
            boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.5), 0 0 30px rgba(234, 88, 12, 0.3)',
            border: '2px solid var(--primary)',
            textAlign: 'center',
            animation: 'fadeIn 0.2s ease'
          }}>
            <div style={{ fontSize: '3.5rem', marginBottom: '12px' }}>🛎️</div>
            <h2 style={{ fontSize: '1.5rem', fontWeight: '900', color: 'var(--text-main)', margin: '0 0 10px 0' }}>
              早安！今日尚未開店
            </h2>
            <p style={{ fontSize: '0.95rem', color: 'var(--text-muted)', lineHeight: '1.6', marginBottom: '24px' }}>
              本日日期：<strong style={{ color: 'var(--primary)' }}>{getTodayLocalDate()}</strong><br />
              點擊下方按鈕以啟動本日營業，系統將正式開放顧客進行線上點餐！
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <button
                type="button"
                onClick={async () => {
                  setShowDailyOpenPromptModal(false);
                  await handleToggleStoreOpen();
                }}
                style={{
                  width: '100%',
                  padding: '16px',
                  fontSize: '1.15rem',
                  fontWeight: '900',
                  backgroundColor: '#ea580c',
                  color: 'white',
                  border: 'none',
                  borderRadius: '10px',
                  cursor: 'pointer',
                  boxShadow: '0 4px 14px rgba(234, 88, 12, 0.4)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px'
                }}
              >
                🛎️ 立即執行【今日開店】(開啟線上點餐)
              </button>

              <button
                type="button"
                onClick={() => setShowDailyOpenPromptModal(false)}
                style={{
                  width: '100%',
                  padding: '12px',
                  fontSize: '0.9rem',
                  fontWeight: 'bold',
                  backgroundColor: 'var(--bg-body)',
                  color: 'var(--text-muted)',
                  border: '1px solid var(--border)',
                  borderRadius: '8px',
                  cursor: 'pointer'
                }}
              >
                稍後再開 (先使用現場收銀)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* POS Watched Low Stock Alert Banner */}
      {watchedLowStockItems.length > 0 && (
        <div style={{
          backgroundColor: '#fef2f2',
          borderBottom: '2px solid #ef4444',
          color: '#991b1b',
          padding: '8px 16px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          fontSize: '0.82rem',
          fontWeight: 'bold',
          zIndex: 90
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', overflow: 'hidden' }}>
            <span style={{ fontSize: '1.1rem' }}>⚠️</span>
            <span style={{ color: '#b91c1c', whiteSpace: 'nowrap' }}>【關注品項補貨提醒】</span>
            <span style={{ fontWeight: 'normal', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>
              {watchedLowStockItems.map(i => `${i.name} (剩 ${i.qty}${i.unit} / 警戒 ${i.minStock}${i.unit})`).join('、')}
              &nbsp;庫存偏低或缺貨，請及時叫貨補庫存！
            </span>
          </div>
          <button
            type="button"
            onClick={() => setShowStockAlertModal(true)}
            style={{
              padding: '3px 8px',
              fontSize: '0.75rem',
              backgroundColor: '#ef4444',
              color: 'white',
              border: 'none',
              borderRadius: '4px',
              cursor: 'pointer',
              fontWeight: 'bold',
              whiteSpace: 'nowrap',
              marginLeft: '12px'
            }}
          >
            📋 查看明細 ({watchedLowStockItems.length})
          </button>
        </div>
      )}

      {viewState === 'pos' ? (
        /* POS Main Workspace */
        <div style={{
          display: 'flex',
          flex: 1,
          overflow: 'hidden',
          height: 'calc(100vh - 57px)'
        }}>
          {/* Left Panel: Menu Item Grid with Giant Switch Tabs */}
          <div style={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            overflowY: 'hidden',
            padding: '12px 16px',
            borderRight: '1px solid var(--border)',
            gap: '10px',
            minHeight: 0
          }}>
            {/* Giant Category switcher tabs */}
            <div style={{
              display: 'flex',
              gap: '12px',
              overflowX: 'auto',
              paddingBottom: '4px'
            }}>
              {categories.map((cat) => {
                const isCatActive = activeCategory === cat.id;
                const catItemCount = menuItems.filter(i => (i.category === cat.id) || (cat.id === 'combos' && (i.category === 'combos' || i.customizations?.is_combo))).length;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setActiveCategory(cat.id)}
                    style={{
                      flex: '1 1 auto',
                      minWidth: '150px',
                      height: '52px',
                      fontSize: '1.05rem',
                      fontWeight: '900',
                      borderRadius: '10px',
                      border: '2px solid',
                      borderColor: isCatActive ? 'var(--primary)' : 'var(--border)',
                      backgroundColor: isCatActive ? 'var(--primary)' : 'var(--bg-card)',
                      color: isCatActive ? 'white' : 'var(--text-main)',
                      cursor: 'pointer',
                      boxShadow: isCatActive ? 'var(--shadow-md)' : 'none',
                      transition: 'all 0.15s ease',
                      display: 'flex',
                      justifyContent: 'center',
                      alignItems: 'center',
                      gap: '6px',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    <span>{cat.icon || '🍜'}</span>
                    <span>{cat.name} ({catItemCount})</span>
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => setActiveCategory('orders')}
                style={{
                  flex: '1 1 auto',
                  minWidth: '180px',
                  height: '52px',
                  fontSize: '1.05rem',
                  fontWeight: '900',
                  borderRadius: '10px',
                  border: '2px solid',
                  borderColor: activeCategory === 'orders' ? '#10b981' : 'var(--border)',
                  backgroundColor: activeCategory === 'orders' ? '#10b981' : 'var(--bg-card)',
                  color: activeCategory === 'orders' ? 'white' : 'var(--text-main)',
                  cursor: 'pointer',
                  boxShadow: activeCategory === 'orders' ? 'var(--shadow-md)' : 'none',
                  transition: 'all 0.15s ease',
                  display: 'flex',
                  justifyContent: 'center',
                  alignItems: 'center',
                  gap: '8px',
                  whiteSpace: 'nowrap'
                }}
              >
                {(() => {
                  const pendingCustomerOrders = orders.filter(o => {
                    const isDeliveryOrder = o.type === 'uber' || o.type === 'ubereats' || o.type === 'foodpanda' || o.type === 'panda' || o.type === 'delivery' ||
                      String(o.serialNum || o.order_number || '').startsWith('U-') ||
                      String(o.serialNum || o.order_number || '').startsWith('P-') ||
                      String(o.customerName || '').includes('熊貓') || String(o.customerName || '').includes('Uber');
                    const isCust = !isDeliveryOrder && Boolean(!o.cashier || o.isOnline || (o.customerPhone && o.customerPhone.length > 0) || o.pickupTime || o.source === 'customer');
                    return isCust && o.status !== 'completed' && o.status !== 'deleted';
                  });
                  return (
                    <span>
                      📋 雲端接單與紀錄 ({orders.length}{pendingCustomerOrders.length > 0 ? ` · 🔔 ${pendingCustomerOrders.length} 待出餐` : ''})
                    </span>
                  );
                })()}
              </button>
            </div>

            {/* Giant Grid Container - filling height */}
            <div style={{
              flex: 1,
              overflowY: 'auto',
              paddingBottom: '10px'
            }}>
              {activeCategory === 'orders' ? (
                /* Orders list */
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', textAlign: 'left' }}>
                  {/* Order Type Filter Tabs */}
                  {(() => {
                    const validOrders = orders.filter(o => o.status !== 'deleted');
                    const deletedOrders = orders.filter(o => o.status === 'deleted');
                    const isTest = (o) => o.type === 'test' || o.is_test === true || o.isTest === true || o.items?.is_test === true || String(o.serialNum || o.order_number || '').startsWith('TEST-') || String(o.serialNum || o.order_number || '').startsWith('TEST');
                    const isUber = (o) => !isTest(o) && (o.type === 'uber' || o.type === 'ubereats' || o.paymentMethod === 'ubereats' || String(o.serialNum || o.order_number || '').startsWith('U-'));
                    const isPanda = (o) => !isTest(o) && (o.type === 'foodpanda' || o.type === 'panda' || o.paymentMethod === 'foodpanda' || String(o.serialNum || o.order_number || '').startsWith('P-'));
                    const isDelivery = (o) => !isTest(o) && (isUber(o) || isPanda(o) || o.type === 'delivery');
                    const isCustomerOrder = (o) => !isTest(o) && !isDelivery(o) && Boolean(!o.cashier || o.isOnline || (o.customerPhone && o.customerPhone.length > 0) || o.pickupTime || o.source === 'customer');
                    const isDine = (o) => !isTest(o) && o.type === 'dine-in' && !isDelivery(o) && !isCustomerOrder(o);
                    const isTake = (o) => !isTest(o) && o.type !== 'dine-in' && !isDelivery(o) && !isCustomerOrder(o);
                    const isOnline = (o) => isCustomerOrder(o);

                    const dineCount = validOrders.filter(isDine).length;
                    const takeCount = validOrders.filter(isTake).length;
                    const deliveryCount = validOrders.filter(isDelivery).length;
                    const uberCount = validOrders.filter(isUber).length;
                    const pandaCount = validOrders.filter(isPanda).length;
                    const onlineOrders = validOrders.filter(isOnline);
                    const onlineCount = onlineOrders.length;
                    const onlinePendingCount = onlineOrders.filter(o => o.status !== 'completed' && o.status !== 'ready').length;
                    const testOrders = validOrders.filter(isTest);
                    const testCount = testOrders.length;

                    const tabs = [
                      { id: 'all', label: `全部 (${validOrders.length})` },
                      { 
                        id: 'online', 
                        label: `📱 線上點餐 (${onlineCount}${onlinePendingCount > 0 ? ` · 待做${onlinePendingCount}` : ''})`,
                        hasAlert: onlinePendingCount > 0
                      },
                      { id: 'dine-in', label: `🍽️ 內用 (${dineCount})` },
                      { id: 'takeout', label: `🥡 現場外帶 (${takeCount})` },
                      { id: 'delivery', label: `🛵 外送 (${deliveryCount})` },
                      { id: 'uber', label: `🛵 Uber (${uberCount})` },
                      { id: 'foodpanda', label: `🐼 熊貓 (${pandaCount})` },
                      ...(testCount > 0 ? [{ id: 'test', label: `🧪 測試單 (${testCount})` }] : []),
                      { id: 'deleted', label: `🗑️ 已作廢 (${deletedOrders.length})` }
                    ];

                    return (
                      <div style={{ display: 'flex', gap: '6px', overflowX: 'auto', paddingBottom: '4px', borderBottom: '1px solid var(--border)', marginBottom: '4px' }}>
                        {tabs.map(t => {
                          const isSelected = orderHistoryFilter === t.id;
                          return (
                            <button
                              key={t.id}
                              type="button"
                              onClick={() => setOrderHistoryFilter(t.id)}
                              style={{
                                padding: '5px 12px',
                                borderRadius: '20px',
                                border: isSelected 
                                  ? (t.id === 'online' ? '2px solid #7c3aed' : (t.id === 'test' ? '2px solid #9333ea' : (t.id === 'deleted' ? '2px solid #ef4444' : '2px solid var(--primary)'))) 
                                  : (t.hasAlert ? '2px solid #8b5cf6' : (t.id === 'test' ? '1px solid #d8b4fe' : '1px solid var(--border)')),
                                backgroundColor: isSelected 
                                  ? (t.id === 'online' ? '#7c3aed' : (t.id === 'test' ? '#9333ea' : (t.id === 'deleted' ? '#ef4444' : 'var(--primary)'))) 
                                  : (t.hasAlert ? '#ede9fe' : (t.id === 'test' ? '#faf5ff' : 'var(--bg-card)')),
                                color: isSelected 
                                  ? 'white' 
                                  : (t.hasAlert ? '#6d28d9' : (t.id === 'test' ? '#7e22ce' : (t.id === 'deleted' ? '#991b1b' : 'var(--text-main)'))),
                                fontSize: '0.8rem',
                                fontWeight: 'bold',
                                cursor: 'pointer',
                                whiteSpace: 'nowrap',
                                transition: 'all 0.15s ease'
                              }}
                            >
                              {t.label}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })()}

                  {(() => {
                    const validOrders = orders.filter(o => o.status !== 'deleted');
                    const deletedOrders = orders.filter(o => o.status === 'deleted');
                    const isTest = (o) => o.type === 'test' || o.is_test === true || o.isTest === true || o.items?.is_test === true || String(o.serialNum || o.order_number || '').startsWith('TEST-') || String(o.serialNum || o.order_number || '').startsWith('TEST');
                    const isUber = (o) => !isTest(o) && (o.type === 'uber' || o.type === 'ubereats' || o.paymentMethod === 'ubereats' || String(o.serialNum || o.order_number || '').startsWith('U-'));
                    const isPanda = (o) => !isTest(o) && (o.type === 'foodpanda' || o.type === 'panda' || o.paymentMethod === 'foodpanda' || String(o.serialNum || o.order_number || '').startsWith('P-'));
                    const isDelivery = (o) => !isTest(o) && (isUber(o) || isPanda(o) || o.type === 'delivery');
                    const isCustomerOrder = (o) => !isTest(o) && !isDelivery(o) && Boolean(!o.cashier || o.isOnline || (o.customerPhone && o.customerPhone.length > 0) || o.pickupTime || o.source === 'customer');
                    const isDine = (o) => !isTest(o) && o.type === 'dine-in' && !isDelivery(o) && !isCustomerOrder(o);
                    const isTake = (o) => !isTest(o) && o.type !== 'dine-in' && !isDelivery(o) && !isCustomerOrder(o);
                    const isOnline = (o) => isCustomerOrder(o);

                    const filteredOrders = orderHistoryFilter === 'deleted'
                      ? deletedOrders
                      : validOrders.filter(o => {
                          if (orderHistoryFilter === 'test') return isTest(o);
                          if (orderHistoryFilter === 'online') return isOnline(o);
                          if (orderHistoryFilter === 'dine-in') return isDine(o);
                          if (orderHistoryFilter === 'takeout') return isTake(o);
                          if (orderHistoryFilter === 'delivery') return isDelivery(o);
                          if (orderHistoryFilter === 'uber') return isUber(o);
                          if (orderHistoryFilter === 'foodpanda') return isPanda(o);
                          return true;
                        });

                    if (filteredOrders.length === 0) {
                      return <div style={{ color: 'var(--text-muted)', fontSize: '0.85rem', padding: '20px', textAlign: 'center' }}>此分類下暫無訂單記錄</div>;
                    }

                    return filteredOrders.map(order => {
                      const isTestOrder = isTest(order);
                      const isDeliveryOrder = isDelivery(order);
                      const isCustomerOrder = !isTestOrder && !isDeliveryOrder && Boolean(!order.cashier || order.isOnline || (order.customerPhone && order.customerPhone.length > 0) || order.pickupTime || order.source === 'customer');
                      const isCustomerUnfinished = isCustomerOrder && order.status !== 'completed' && order.status !== 'deleted' && order.status !== 'cancelled' && order.status !== 'rejected';

                      return (
                        <div 
                          key={order.id} 
                          style={{ 
                            padding: '14px', 
                            border: order.status === 'deleted' ? '2px solid #ef4444' : (isTestOrder ? '2px solid #c084fc' : (isCustomerOrder ? (isCustomerUnfinished ? '2px solid #8b5cf6' : '1px solid var(--border)') : '1px solid var(--border)')), 
                            borderRadius: '10px', 
                            backgroundColor: order.status === 'deleted' ? 'rgba(239, 68, 68, 0.04)' : (isTestOrder ? '#faf5ff' : (isCustomerOrder ? (isCustomerUnfinished ? 'rgba(139, 92, 246, 0.05)' : 'var(--bg-card)') : 'var(--bg-card)')),
                            boxShadow: isCustomerUnfinished ? '0 4px 14px rgba(139, 92, 246, 0.15)' : (isTestOrder ? '0 2px 10px rgba(192, 132, 252, 0.2)' : 'none'),
                            position: 'relative',
                            transition: 'all 0.2s ease',
                            opacity: order.status === 'deleted' ? 0.88 : 1
                          }}
                        >
                          {/* Deleted Notice Banner */}
                          {order.status === 'deleted' && (
                            <div style={{
                              backgroundColor: '#fee2e2',
                              color: '#991b1b',
                              border: '1px solid #f87171',
                              borderRadius: '6px',
                              padding: '6px 10px',
                              fontSize: '0.8rem',
                              fontWeight: 'bold',
                              marginBottom: '8px',
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              flexWrap: 'wrap',
                              gap: '6px'
                            }}>
                              <span>🗑️ 本筆訂單已作廢：{order.remarks || '已作廢'}</span>
                              <button
                                type="button"
                                onClick={() => handleRestorePosOrder(order.id, order.serialNum)}
                                style={{
                                  padding: '3px 8px',
                                  backgroundColor: '#10b981',
                                  color: 'white',
                                  border: 'none',
                                  borderRadius: '4px',
                                  fontSize: '0.75rem',
                                  fontWeight: 'bold',
                                  cursor: 'pointer'
                                }}
                              >
                                ↩️ 復原此單據
                              </button>
                            </div>
                          )}

                          {/* Order Header */}
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.85rem', fontWeight: 'bold', borderBottom: '1px solid var(--border)', paddingBottom: '6px', marginBottom: '8px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                              {isTestOrder ? (
                                <span style={{
                                  background: 'linear-gradient(135deg, #7e22ce, #9333ea)',
                                  color: 'white',
                                  padding: '3px 8px',
                                  borderRadius: '6px',
                                  fontSize: '0.75rem',
                                  fontWeight: '900',
                                  letterSpacing: '0.5px'
                                }}>
                                  🧪 測試單 (不計入營收)
                                </span>
                              ) : isCustomerOrder ? (
                                <span style={{
                                  background: 'linear-gradient(135deg, #7c3aed, #a855f7)',
                                  color: 'white',
                                  padding: '3px 8px',
                                  borderRadius: '6px',
                                  fontSize: '0.75rem',
                                  fontWeight: '900',
                                  letterSpacing: '0.5px'
                                }}>
                                  📱 線上點餐
                                </span>
                              ) : isDeliveryOrder ? (
                                null
                              ) : (
                                <span style={{
                                  backgroundColor: 'var(--bg-body)',
                                  color: 'var(--text-muted)',
                                  padding: '2px 6px',
                                  borderRadius: '4px',
                                  fontSize: '0.72rem',
                                  border: '1px solid var(--border)'
                                }}>
                                  🖥️ POS現場單
                                </span>
                              )}

                              <span style={{ fontSize: '1.05rem', fontWeight: '900', color: isTestOrder ? '#7e22ce' : (isCustomerOrder ? '#7c3aed' : 'var(--text-main)') }}>
                                單號: {order.serialNum}
                              </span>

                              {(() => {
                                const isUberOrder = order.type === 'uber' || order.type === 'ubereats' || order.paymentMethod === 'ubereats' || String(order.serialNum || order.order_number || '').startsWith('U-');
                                const isPandaOrder = order.type === 'foodpanda' || order.type === 'panda' || order.paymentMethod === 'foodpanda' || String(order.serialNum || order.order_number || '').startsWith('P-');
                                if (isUberOrder) {
                                  return (
                                    <span style={{
                                      padding: '2px 8px',
                                      borderRadius: '6px',
                                      fontSize: '0.75rem',
                                      fontWeight: 'bold',
                                      backgroundColor: 'rgba(6, 193, 103, 0.15)',
                                      color: '#06C167',
                                      border: '1px solid #06C167'
                                    }}>
                                      🛵 外送 (Uber)
                                    </span>
                                  );
                                }
                                if (isPandaOrder) {
                                  return (
                                    <span style={{
                                      padding: '2px 8px',
                                      borderRadius: '6px',
                                      fontSize: '0.75rem',
                                      fontWeight: 'bold',
                                      backgroundColor: 'rgba(215, 15, 100, 0.15)',
                                      color: '#D70F64',
                                      border: '1px solid #D70F64'
                                    }}>
                                      🐼 外送 (熊貓)
                                    </span>
                                  );
                                }
                                if (order.type === 'delivery' || String(order.serialNum || order.order_number || '').startsWith('D-')) {
                                  return (
                                    <span style={{
                                      padding: '2px 8px',
                                      borderRadius: '6px',
                                      fontSize: '0.75rem',
                                      fontWeight: 'bold',
                                      backgroundColor: '#0284c7',
                                      color: '#ffffff',
                                      boxShadow: '0 1px 3px rgba(2, 132, 199, 0.3)'
                                    }}>
                                      🛵 Lalamove 外送
                                    </span>
                                  );
                                }
                                return (
                                  <span style={{
                                    padding: '2px 8px',
                                    borderRadius: '6px',
                                    fontSize: '0.75rem',
                                    fontWeight: 'bold',
                                    backgroundColor: order.type === 'dine-in' ? 'rgba(59, 130, 246, 0.12)' : 'rgba(249, 115, 22, 0.12)',
                                    color: order.type === 'dine-in' ? '#2563eb' : '#ea580c'
                                  }}>
                                    {order.type === 'dine-in' ? (order.tableName ? `🪑 ${isCustomerOrder ? '線上內用' : '內用'} ${order.tableName} 桌` : (isCustomerOrder ? '🪑 線上內用' : '🪑 內用')) : (isCustomerOrder ? '🥡 線上外帶' : '🥡 現場外帶')}
                                  </span>
                                );
                              })()}

                              {/* Status Tag */}
                              {isCustomerOrder ? (() => {
                                if (order.status === 'cancelled' || order.status === 'rejected') {
                                  return (
                                    <span style={{ padding: '3px 8px', borderRadius: '6px', fontSize: '0.75rem', fontWeight: 'bold', backgroundColor: '#fee2e2', color: '#dc2626', border: '1px solid #fca5a5' }}>
                                      ❌ 無法提供 (已取消)
                                    </span>
                                  );
                                }
                                if (order.status === 'preparing') {
                                  return (
                                    <span style={{ padding: '3px 8px', borderRadius: '6px', fontSize: '0.75rem', fontWeight: 'bold', backgroundColor: '#ede9fe', color: '#7c3aed', border: '1px solid #c4b5fd' }}>
                                      🍜 收單製作中
                                    </span>
                                  );
                                }
                                if (order.status === 'completed' || order.status === 'ready') {
                                  return (
                                    <span style={{ padding: '3px 8px', borderRadius: '6px', fontSize: '0.75rem', fontWeight: 'bold', backgroundColor: '#dcfce7', color: '#15803d', border: '1px solid #86efac' }}>
                                      ✔ 製作完成
                                    </span>
                                  );
                                }
                                // Default: received
                                return (
                                  <span style={{ padding: '3px 8px', borderRadius: '6px', fontSize: '0.75rem', fontWeight: 'bold', backgroundColor: '#ffedd5', color: '#c2410c', border: '1px solid #fdba74' }}>
                                    ⏳ 等待收單
                                  </span>
                                );
                              })() : isDeliveryOrder ? (() => {
                                if (order.status === 'cancelled' || order.status === 'deleted') {
                                  return (
                                    <span style={{ padding: '3px 8px', borderRadius: '6px', fontSize: '0.75rem', fontWeight: 'bold', backgroundColor: '#fee2e2', color: '#dc2626', border: '1px solid #fca5a5' }}>
                                      ❌ 平台已作廢/取消
                                    </span>
                                  );
                                }
                                return (
                                  <span style={{
                                    padding: '2px 8px',
                                    borderRadius: '4px',
                                    fontSize: '0.72rem',
                                    fontWeight: 'bold',
                                    backgroundColor: 'rgba(22, 163, 74, 0.12)',
                                    color: '#16a34a'
                                  }}>
                                    ✔ 外送自動出單 (免手動接單)
                                  </span>
                                );
                              })() : (
                                <span style={{
                                  padding: '2px 6px',
                                  borderRadius: '4px',
                                  fontSize: '0.72rem',
                                  fontWeight: 'bold',
                                  backgroundColor: 'rgba(22, 163, 74, 0.12)',
                                  color: '#16a34a'
                                }}>
                                  ✔ 已完成
                                </span>
                              )}
                            </div>

                            <span style={{ fontSize: '1.05rem', fontWeight: '900', color: 'var(--primary)' }}>
                              NT$ {order.total}
                            </span>
                          </div>

                          {/* Customer Details for Online Orders */}
                          {isCustomerOrder && (() => {
                            const isDeliveryOrder = order.type === 'delivery' || String(order.serialNum || order.order_number || '').startsWith('D-');
                            return (
                              <div style={{
                                backgroundColor: isDeliveryOrder ? '#f0f9ff' : 'rgba(139, 92, 246, 0.08)',
                                borderRadius: '6px',
                                padding: '8px 10px',
                                fontSize: '0.78rem',
                                color: isDeliveryOrder ? '#0369a1' : '#5b21b6',
                                fontWeight: 'bold',
                                marginBottom: '8px',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: '6px'
                              }}>
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'center' }}>
                                  <span style={{ backgroundColor: isDeliveryOrder ? '#0284c7' : '#7c3aed', color: '#fff', padding: '1px 7px', borderRadius: '4px', fontSize: '0.72rem' }}>
                                    {isDeliveryOrder ? '🛵 Lalamove 外送' : '📱 線上點餐'}
                                  </span>
                                  {order.customerName && <span>👤 姓名: {order.customerName}</span>}
                                  {order.customerPhone && <span>📞 電話: {order.customerPhone}</span>}
                                  {order.pickupTime && (
                                    <span style={{ backgroundColor: '#fef3c7', color: '#b45309', border: '1px solid #fcd34d', fontWeight: 'bold', padding: '1px 8px', borderRadius: '4px' }}>
                                      ⏰ {order.pickupTime}
                                    </span>
                                  )}
                                  <span>
                                    💰 付款: {
                                      (order.paymentMethod === 'linepay' || order.paymentMethod === 'LINE Pay') ? `🟢 LINE Pay 已付${order.paymentNote || order.transferLast5 ? ` (註記: ${order.paymentNote || order.transferLast5})` : ''}` :
                                      (order.paymentMethod === 'twqr' || order.paymentMethod === 'twqr_transfer' || order.paymentMethod === 'TWQR') ? `🏦 TWQR/轉帳 (末5碼: ${order.paymentNote || order.transferLast5 || '無'})` :
                                      order.paymentMethod === 'online' ? '💳 線上已刷卡' :
                                      (order.paymentMethod === 'cash' || order.paymentMethod === 'counter' ? (isDeliveryOrder ? '💵 貨到付款 (司機代收)' : '現場現金') : order.paymentMethod)
                                    }
                                  </span>
                                  {order.remarks && <span style={{ color: '#b91c1c' }}>📝 備註: {order.remarks}</span>}
                                </div>

                                {/* 外送專用送達地址與一鍵複製叫車資訊 */}
                                {isDeliveryOrder && order.deliveryAddress && (
                                  <div style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'space-between',
                                    backgroundColor: '#ffffff',
                                    padding: '6px 10px',
                                    borderRadius: '6px',
                                    border: '1px solid #bae6fd',
                                    gap: '8px',
                                    marginTop: '2px'
                                  }}>
                                    <div style={{ wordBreak: 'break-all', flex: 1 }}>
                                      <span>📍 送達地址: </span>
                                      <strong style={{ color: '#0f172a', fontSize: '0.85rem' }}>{order.deliveryAddress}</strong>
                                      {order.deliveryFee !== undefined && (
                                        <span style={{ marginLeft: '8px', fontSize: '0.75rem', color: '#0284c7' }}>
                                          (運費: {order.deliveryFee > 0 ? `NT$ ${order.deliveryFee}` : '免運費'})
                                        </span>
                                      )}
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const text = `${order.deliveryAddress} (${order.customerName || '顧客'} / ${order.customerPhone || ''})`;
                                        if (navigator.clipboard) {
                                          navigator.clipboard.writeText(text);
                                          alert(`已複製送達地址與聯絡電話至剪貼簿！\n可直接貼入 Lalamove 叫車：\n${text}`);
                                        }
                                      }}
                                      style={{
                                        backgroundColor: '#0284c7',
                                        color: 'white',
                                        border: 'none',
                                        borderRadius: '4px',
                                        padding: '3px 8px',
                                        fontSize: '0.72rem',
                                        cursor: 'pointer',
                                        whiteSpace: 'nowrap',
                                        fontWeight: 'bold',
                                        boxShadow: '0 1px 3px rgba(2, 132, 199, 0.3)'
                                      }}
                                      title="一鍵複製地址與電話，方便在 Lalamove App 叫車"
                                    >
                                      📋 複製叫車資訊
                                    </button>
                                  </div>
                                )}
                              </div>
                            );
                          })()}

                          {/* Items Breakdown */}
                          <div style={{ fontSize: '0.82rem', color: 'var(--text-main)', lineHeight: '1.5' }}>
                            {(!order.items || order.items.length === 0) ? (
                              <div style={{ color: '#ef4444', fontSize: '0.75rem', fontWeight: 'bold' }}>⚠️ 無品項明細 (可由記帳系統補登)</div>
                            ) : (
                            (order.items || []).map((it, idx) => (
                              <div key={idx} style={{ display: 'flex', alignItems: 'baseline', gap: '6px', flexWrap: 'wrap' }}>
                                <strong>• {it.name}</strong>
                                <span style={{ color: 'var(--primary)', fontWeight: 'bold' }}>x{it.quantity}</span>
                                {it.forWhom && !(it.specs && (Array.isArray(it.specs) ? it.specs.some(s => String(s).includes(it.forWhom)) : String(it.specs).includes(it.forWhom))) && (
                                  <span style={{ fontSize: '0.72rem', backgroundColor: '#e0e7ff', color: '#3730a3', padding: '1px 6px', borderRadius: '4px', fontWeight: 'bold' }}>
                                    👤 {it.forWhom}
                                  </span>
                                )}
                                {it.specs && (Array.isArray(it.specs) ? it.specs.length > 0 : String(it.specs).trim()) && (
                                  <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                                    ({Array.isArray(it.specs) ? it.specs.join(', ') : String(it.specs)})
                                  </span>
                                )}
                                {it.note && !(it.specs && (Array.isArray(it.specs) ? it.specs.some(s => String(s).includes(it.note)) : String(it.specs).includes(it.note))) && (
                                  <span style={{ fontSize: '0.75rem', color: '#b91c1c', fontWeight: 'bold' }}>
                                    [{it.note}]
                                  </span>
                                )}
                              </div>
                            )))}
                          </div>

                          {/* Footer Action Controls */}
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '10px', paddingTop: '8px', borderTop: '1px dashed var(--border)' }}>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              下單時間: {order.time || new Date(order.timestamp).toLocaleTimeString('zh-TW', { hour12: false })}
                              {!isCustomerOrder && order.customerName ? ` (${order.customerName})` : ''}
                            </div>

                            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                              {/* Online Customer Order 4-Stage Controls (外送平台單嚴格排除，不顯示接單製作/製作完成等按鈕) */}
                              {isCustomerOrder && !isDeliveryOrder && order.status !== 'deleted' && (
                                <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                                  {(order.status === 'received' || !order.status) && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => handleUpdateOrderStatus(order.id, 'preparing')}
                                        style={{
                                          padding: '6px 12px',
                                          fontSize: '0.82rem',
                                          backgroundColor: '#7c3aed',
                                          color: 'white',
                                          border: 'none',
                                          borderRadius: '6px',
                                          cursor: 'pointer',
                                          fontWeight: 'bold',
                                          display: 'flex',
                                          alignItems: 'center',
                                          gap: '4px',
                                          boxShadow: '0 2px 6px rgba(124, 58, 237, 0.3)'
                                        }}
                                        title="確認收單，顧客端將即時顯示【收單製作中】"
                                      >
                                        👨‍🍳 接單製作
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (window.confirm(`確定要將訂單【${order.serialNum || order.id}】標記為【無法提供】嗎？\n顧客端將即時同步顯示無法提供提示。`)) {
                                            handleUpdateOrderStatus(order.id, 'cancelled');
                                          }
                                        }}
                                        style={{
                                          padding: '6px 10px',
                                          fontSize: '0.82rem',
                                          backgroundColor: '#fee2e2',
                                          color: '#dc2626',
                                          border: '1px solid #fca5a5',
                                          borderRadius: '6px',
                                          cursor: 'pointer',
                                          fontWeight: 'bold'
                                        }}
                                        title="食材售罄或尖峰滿單，標記無法提供"
                                      >
                                        ❌ 無法提供
                                      </button>
                                    </>
                                  )}

                                  {order.status === 'preparing' && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => handleUpdateOrderStatus(order.id, 'completed')}
                                        style={{
                                          padding: '6px 14px',
                                          fontSize: '0.82rem',
                                          backgroundColor: '#10b981',
                                          color: 'white',
                                          border: 'none',
                                          borderRadius: '6px',
                                          cursor: 'pointer',
                                          fontWeight: '900',
                                          display: 'flex',
                                          alignItems: 'center',
                                          gap: '4px',
                                          boxShadow: '0 2px 6px rgba(16, 185, 129, 0.3)'
                                        }}
                                        title="餐點已完成，顧客端將發出取餐提示音"
                                      >
                                        ✔ 製作完成
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (window.confirm(`確定要將訂單【${order.serialNum || order.id}】標記為【無法提供】嗎？`)) {
                                            handleUpdateOrderStatus(order.id, 'cancelled');
                                          }
                                        }}
                                        style={{
                                          padding: '6px 10px',
                                          fontSize: '0.82rem',
                                          backgroundColor: '#fee2e2',
                                          color: '#dc2626',
                                          border: '1px solid #fca5a5',
                                          borderRadius: '6px',
                                          cursor: 'pointer',
                                          fontWeight: 'bold'
                                        }}
                                        title="標記無法提供"
                                      >
                                        ❌ 無法提供
                                      </button>
                                    </>
                                  )}

                                  {(order.status === 'cancelled' || order.status === 'rejected') && (
                                    <button
                                      type="button"
                                      onClick={() => handleUpdateOrderStatus(order.id, 'received')}
                                      style={{
                                        padding: '5px 8px',
                                        fontSize: '0.75rem',
                                        backgroundColor: '#f3f4f6',
                                        color: '#4b5563',
                                        border: '1px solid #d1d5db',
                                        borderRadius: '6px',
                                        cursor: 'pointer'
                                      }}
                                      title="誤按恢復為等待收單"
                                    >
                                      ↩ 恢復接單
                                    </button>
                                  )}
                                </div>
                              )}

                              <button
                                type="button"
                                onClick={() => handleOpenEditPosOrderModal(order)}
                                style={{ padding: '5px 10px', fontSize: '0.75rem', backgroundColor: 'rgba(234, 88, 12, 0.08)', color: 'var(--primary)', border: '1px solid var(--primary)', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
                                title="編輯訂單內容"
                              >
                                ✏️ 編輯
                              </button>

                              <button
                                type="button"
                                onClick={() => printReceipt(order)}
                                style={{
                                  padding: '6px 12px',
                                  fontSize: '0.8rem',
                                  backgroundColor: isCustomerOrder ? '#fff7ed' : 'transparent',
                                  color: isCustomerOrder ? '#ea580c' : 'var(--text-main)',
                                  border: isCustomerOrder ? '1.5px solid #ea580c' : '1px solid var(--border)',
                                  borderRadius: '6px',
                                  cursor: 'pointer',
                                  fontWeight: 'bold',
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: '4px'
                                }}
                                title="列印或補印出單"
                              >
                                🖨️ 列印
                              </button>

                              {order.status === 'deleted' ? (
                                <button
                                  type="button"
                                  onClick={() => handleRestorePosOrder(order.id, order.serialNum)}
                                  style={{
                                    padding: '5px 12px',
                                    fontSize: '0.75rem',
                                    backgroundColor: '#10b981',
                                    color: 'white',
                                    border: 'none',
                                    borderRadius: '4px',
                                    cursor: 'pointer',
                                    fontWeight: 'bold',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '4px'
                                  }}
                                  title="復原此筆已作廢訂單"
                                >
                                  ↩️ 復原單據
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => handleDeletePosOrder(order.id, order.serialNum)}
                                  style={{
                                    padding: '5px 10px',
                                    fontSize: '0.75rem',
                                    backgroundColor: 'rgba(239, 68, 68, 0.08)',
                                    color: '#ef4444',
                                    border: '1px solid rgba(239, 68, 68, 0.3)',
                                    borderRadius: '4px',
                                    cursor: 'pointer',
                                    fontWeight: 'bold',
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: '2px'
                                  }}
                                  title="作廢此筆訂單，將移至【已作廢】分頁 (可隨時查閱與復原)"
                                >
                                  🗑️ 作廢
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              ) : (
                /* Products grid for the active category (Supports combos, mee-sua, specialties, and any category!) */
                <div style={{
                  display: 'grid',
                  gridTemplateColumns: activeCategory === 'combos' ? 'repeat(auto-fit, minmax(210px, 1fr))' : 'repeat(auto-fill, minmax(175px, 1fr))',
                  gap: '14px'
                }}>
                  {menuItems.filter(item => (item.category === activeCategory) || (activeCategory === 'combos' && (item.category === 'combos' || item.customizations?.is_combo))).map(item => {
                    const isAvailable = item.customizations?.is_available !== false;
                    const isCombo = item.customizations?.is_combo || item.category === 'combos';
                    return (
                      <div
                        key={item.id}
                        onClick={() => {
                          if (isManagingSoldOut) {
                            handleToggleItemAvailability(item);
                          } else {
                            handleProductClick(item);
                          }
                        }}
                        style={{
                          backgroundColor: isAvailable 
                            ? (isCombo ? 'rgba(255, 107, 53, 0.08)' : (item.category === 'specialties' ? 'rgba(220, 38, 38, 0.05)' : 'rgba(255, 107, 53, 0.05)'))
                            : 'var(--bg-body)',
                          border: isAvailable 
                            ? (isCombo ? '2px solid var(--primary)' : (item.category === 'specialties' ? '2px solid rgba(220, 38, 38, 0.3)' : '2px solid rgba(255, 107, 53, 0.3)'))
                            : '2px solid var(--border)',
                          borderRadius: '14px',
                          padding: '14px 12px',
                          minHeight: '118px',
                          display: 'flex',
                          flexDirection: 'column',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          cursor: isAvailable ? 'pointer' : 'not-allowed',
                          userSelect: 'none',
                          boxShadow: 'var(--shadow-sm)',
                          transition: 'all 0.1s ease',
                          textAlign: 'center',
                          position: 'relative',
                          opacity: isAvailable ? 1 : 0.55
                        }}
                      >
                        {isCombo && <span style={{ fontSize: '1.5rem' }}>🍱</span>}
                        <div style={{ fontSize: isCombo ? '1.18rem' : '1.35rem', fontWeight: '900', lineHeight: '1.25', color: 'var(--text-main)' }}>
                          {item.name}
                        </div>
                        <span className="price-tag" style={{ fontSize: '1.18rem', fontWeight: '900', color: isAvailable ? 'var(--primary)' : 'var(--text-muted)' }}>
                          NT$ {item.price} {isCombo ? '起' : ''}
                        </span>
                        {isManagingSoldOut ? (
                          <button
                            type="button"
                            onClick={(e) => handleToggleItemAvailability(item, e)}
                            style={{
                              position: 'absolute',
                              top: '6px',
                              right: '6px',
                              fontSize: '0.65rem',
                              fontWeight: 'bold',
                              backgroundColor: isAvailable ? '#10b981' : '#ef4444',
                              color: 'white',
                              border: 'none',
                              padding: '3px 8px',
                              borderRadius: '6px',
                              cursor: 'pointer',
                              zIndex: 10,
                              boxShadow: '0 2px 4px rgba(0,0,0,0.2)'
                            }}
                          >
                            {isAvailable ? '🟢 供應中' : '🔴 已售完'}
                          </button>
                        ) : (
                          <>
                            {!isAvailable ? (
                              <span style={{
                                position: 'absolute',
                                top: '6px',
                                right: '6px',
                                fontSize: '0.65rem',
                                fontWeight: 'bold',
                                backgroundColor: '#ef4444',
                                color: 'white',
                                padding: '2px 6px',
                                borderRadius: '4px'
                              }}>
                                🔴 售完
                              </span>
                            ) : isCombo ? (
                              <span style={{
                                position: 'absolute',
                                top: '6px',
                                right: '6px',
                                fontSize: '0.6rem',
                                fontWeight: 'bold',
                                backgroundColor: 'var(--primary)',
                                color: 'white',
                                padding: '2px 6px',
                                borderRadius: '4px'
                              }}>
                                🍱 套餐組合
                              </span>
                            ) : item.customizations && (
                              <span style={{
                                position: 'absolute',
                                top: '6px',
                                right: '6px',
                                fontSize: '0.55rem',
                                fontWeight: 'bold',
                                backgroundColor: 'rgba(255, 107, 53, 0.12)',
                                color: 'var(--primary)',
                                padding: '1px 5px',
                                borderRadius: '4px'
                              }}>
                                {(item.category === 'mee-sua' || item.customizations?.can_upgrade_combo === true || item.name.includes('麵線')) ? '🍱可升級' : '⚙️客製'}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Right Panel: 【訂單內容】（專屬點餐購物車面板） */}
          <div style={{
            width: '420px',
            maxWidth: '460px',
            backgroundColor: 'var(--bg-card)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'hidden',
            borderLeft: '2px solid var(--border)',
            boxShadow: 'var(--shadow-md)',
            zIndex: 5
          }}>
            {/* Cart Header */}
            <div style={{
              padding: '14px 18px',
              backgroundColor: 'var(--bg-body)',
              borderBottom: '2px solid var(--border)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '1.4rem' }}>🛒</span>
                <h2 style={{ fontSize: '1.2rem', fontWeight: '900', margin: 0, color: 'var(--text-main)' }}>
                  本次點餐內容
                </h2>
                <span style={{
                  backgroundColor: 'var(--primary)',
                  color: 'white',
                  fontSize: '0.85rem',
                  fontWeight: '900',
                  padding: '2px 8px',
                  borderRadius: '20px'
                }}>
                  {cart.reduce((s, i) => s + i.quantity, 0)} 份
                </span>
              </div>
              {cart.length > 0 && (
                <button
                  type="button"
                  onClick={() => { if (confirm("確定要清空點餐清單嗎？")) setCart([]); }}
                  style={{
                    border: '1px solid #ef4444',
                    backgroundColor: 'rgba(239, 68, 68, 0.08)',
                    color: '#ef4444',
                    borderRadius: '6px',
                    padding: '4px 10px',
                    fontSize: '0.82rem',
                    cursor: 'pointer',
                    fontWeight: 'bold',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px'
                  }}
                >
                  🧹 清空
                </button>
              )}
            </div>

            {/* Cart Items List (Full height scrollable, big text, easy-to-touch controls) */}
            <div style={{
              flex: 1,
              overflowY: 'auto',
              padding: '14px',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px'
            }}>
              {cart.length === 0 ? (
                <div style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  height: '100%',
                  color: 'var(--text-muted)',
                  gap: '12px',
                  textAlign: 'center',
                  padding: '40px 10px'
                }}>
                  <span style={{ fontSize: '3.5rem', opacity: 0.6 }}>🛒</span>
                  <div style={{ fontSize: '1.2rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                    點餐清單目前為空
                  </div>
                  <span style={{ fontSize: '0.92rem', color: 'var(--text-muted)' }}>
                    請點選左側菜單項目加入餐點
                  </span>
                </div>
              ) : (
                cart.map((cartItem) => (
                  <div
                    key={cartItem.cartId}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '8px',
                      border: '1px solid var(--border)',
                      borderRadius: '12px',
                      padding: '12px 14px',
                      backgroundColor: 'var(--bg-body)',
                      boxShadow: 'var(--shadow-sm)'
                    }}
                  >
                    {/* Item Top: Name, specs, edit & delete */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: '1.15rem', fontWeight: 'bold', color: 'var(--text-main)', lineHeight: '1.3' }}>
                          {cartItem.name}
                        </div>
                        {cartItem.specs && cartItem.specs.length > 0 && (
                          <div style={{ fontSize: '0.88rem', color: 'var(--text-muted)', marginTop: '3px', lineHeight: '1.4' }}>
                            {cartItem.specs
                              .map(s => typeof s === 'object' && s ? (s.value || `${s.name ? s.name + ': ' : ''}${s.value}`) : String(s))
                              .filter(Boolean)
                              .map(s => s.replace(/^undefined:\s*/i, ''))
                              .map(s => `• ${s}`)
                              .join(' ')}
                          </div>
                        )}
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <button
                          type="button"
                          onClick={() => handleEditCartItem(cartItem)}
                          style={{
                            padding: '4px 8px',
                            fontSize: '0.8rem',
                            borderRadius: '6px',
                            border: '1px solid var(--primary)',
                            backgroundColor: 'rgba(234, 88, 12, 0.08)',
                            color: 'var(--primary)',
                            cursor: 'pointer',
                            fontWeight: 'bold',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '2px'
                          }}
                          title="修改餐點加料與調料客製"
                        >
                          ✏️ 改
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRemoveFromCart(cartItem.cartId)}
                          style={{
                            border: 'none',
                            backgroundColor: 'transparent',
                            color: '#ef4444',
                            fontSize: '1.2rem',
                            cursor: 'pointer',
                            padding: '2px 4px'
                          }}
                          title="移除此項"
                        >
                          🗑️
                        </button>
                      </div>
                    </div>

                    {/* Item Bottom: Unit price, Qty control, Subtotal */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px dashed var(--border)', paddingTop: '8px', marginTop: '2px' }}>
                      <span style={{ fontSize: '0.88rem', color: 'var(--text-muted)' }}>
                        單價 NT$ {cartItem.itemPrice}
                      </span>

                      {/* Qty edit buttons */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '2px', border: '1px solid var(--border)', borderRadius: '8px', overflow: 'hidden', backgroundColor: 'var(--bg-card)' }}>
                        <button
                          type="button"
                          onClick={() => handleUpdateQty(cartItem.cartId, -1)}
                          style={{
                            border: 'none',
                            background: 'none',
                            width: '34px',
                            height: '34px',
                            fontSize: '1.15rem',
                            fontWeight: 'bold',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            color: 'var(--text-main)'
                          }}
                        >
                          -
                        </button>
                        <span style={{ width: '34px', textAlign: 'center', fontSize: '1.1rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                          {cartItem.quantity}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleUpdateQty(cartItem.cartId, 1)}
                          style={{
                            border: 'none',
                            background: 'none',
                            width: '34px',
                            height: '34px',
                            fontSize: '1.15rem',
                            fontWeight: 'bold',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            color: 'var(--text-main)'
                          }}
                        >
                          +
                        </button>
                      </div>

                      <span style={{ fontSize: '1.18rem', fontWeight: '900', color: 'var(--primary)' }}>
                        NT$ {cartItem.totalPrice}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Cart Footer: Summary & Giant Checkout Trigger Button */}
            <div style={{
              padding: '16px 18px',
              backgroundColor: 'var(--bg-body)',
              borderTop: '2px solid var(--border)',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px',
              boxShadow: '0 -4px 14px rgba(0, 0, 0, 0.06)'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.95rem', color: 'var(--text-muted)' }}>
                <span>商品小計 ({cart.reduce((s, i) => s + i.quantity, 0)} 份):</span>
                <span style={{ fontWeight: 'bold', color: 'var(--text-main)' }}>NT$ {cartTotal}</span>
              </div>

              {discountType !== 'none' && (
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.95rem', color: '#ef4444', fontWeight: 'bold' }}>
                  <span>已套用折讓:</span>
                  <span>- NT$ {discountAmount}</span>
                </div>
              )}

              <div style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'baseline',
                borderTop: '1px dashed var(--border)',
                paddingTop: '8px'
              }}>
                <span style={{ fontSize: '1.15rem', fontWeight: '900', color: 'var(--text-main)' }}>
                  合計應收:
                </span>
                <div style={{ display: 'flex', alignItems: 'baseline', gap: '4px' }}>
                  <span style={{ fontSize: '1.1rem', color: 'var(--primary)', fontWeight: 'bold' }}>NT$</span>
                  <span style={{ fontSize: '2.4rem', fontWeight: '900', color: 'var(--primary)', lineHeight: 1 }}>
                    {finalTotal}
                  </span>
                </div>
              </div>

              {/* Giant Checkout Action Button */}
              <button
                type="button"
                disabled={cart.length === 0}
                onClick={() => {
                  if (cart.length === 0) {
                    alert("點餐清單內尚無餐點項目，請先點選左側菜單！");
                    return;
                  }
                  if (selectedPaymentMethod === '現金') {
                    setCashReceived(String(finalTotal));
                  }
                  setIsCheckoutModalOpen(true);
                }}
                style={{
                  width: '100%',
                  height: '64px',
                  borderRadius: '14px',
                  border: 'none',
                  background: cart.length === 0 ? 'var(--border)' : 'linear-gradient(135deg, #f97316 0%, #ea580c 100%)',
                  color: cart.length === 0 ? 'var(--text-muted)' : '#ffffff',
                  fontSize: '1.35rem',
                  fontWeight: '900',
                  cursor: cart.length === 0 ? 'not-allowed' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '10px',
                  boxShadow: cart.length === 0 ? 'none' : '0 6px 20px rgba(234, 88, 12, 0.4)',
                  transition: 'all 0.15s ease',
                  letterSpacing: '1px'
                }}
              >
                <span>💳 前往結帳</span>
                <span style={{ fontSize: '1.5rem' }}>➔</span>
              </button>
            </div>
          </div>

        {/* =========================================================================
            CHECKOUT POPUP MODAL (結帳專屬彈窗頁面)
            呈現：數字鍵盤、內用外帶、現金支付與線上支付
            ========================================================================= */}
        {isCheckoutModalOpen && (
          <div className="modal-backdrop" style={{
            position: 'fixed',
            top: 0, left: 0, right: 0, bottom: 0,
            backgroundColor: 'rgba(0, 0, 0, 0.78)',
            backdropFilter: 'blur(8px)',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            zIndex: 9999,
            padding: '16px'
          }}>
            <div style={{
              maxWidth: '960px',
              width: '100%',
              maxHeight: '92vh',
              backgroundColor: 'var(--bg-card)',
              borderRadius: '20px',
              border: '2px solid var(--primary)',
              boxShadow: '0 25px 60px -15px rgba(0, 0, 0, 0.7)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              animation: 'fadeIn 0.2s ease-out'
            }}>
              {/* Modal Top Bar */}
              <div style={{
                padding: '16px 24px',
                backgroundColor: 'var(--bg-body)',
                borderBottom: '2px solid var(--border)',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center'
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <div style={{
                    width: '44px',
                    height: '44px',
                    borderRadius: '12px',
                    backgroundColor: 'var(--primary)',
                    color: 'white',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontSize: '1.5rem',
                    boxShadow: '0 4px 10px rgba(234, 88, 12, 0.35)'
                  }}>
                    💳
                  </div>
                  <div>
                    <h2 style={{ fontSize: '1.45rem', fontWeight: '900', margin: 0, color: 'var(--text-main)', letterSpacing: '0.5px' }}>
                      收銀結帳
                    </h2>
                    <div style={{ fontSize: '0.9rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                      共 {cart.reduce((s, i) => s + i.quantity, 0)} 件餐點 · 結帳後自動出單並彈出錢箱
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                  <div style={{
                    backgroundColor: 'rgba(234, 88, 12, 0.12)',
                    border: '2px solid var(--primary)',
                    borderRadius: '14px',
                    padding: '6px 20px',
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: '8px'
                  }}>
                    <span style={{ fontSize: '1.05rem', fontWeight: 'bold', color: 'var(--primary)' }}>應收合計:</span>
                    <span style={{ fontSize: '2.2rem', fontWeight: '900', color: 'var(--primary)', lineHeight: 1 }}>
                      NT$ {finalTotal}
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => setIsCheckoutModalOpen(false)}
                    style={{
                      width: '42px',
                      height: '42px',
                      borderRadius: '50%',
                      border: '1px solid var(--border)',
                      backgroundColor: 'var(--bg-card)',
                      color: 'var(--text-main)',
                      fontSize: '1.4rem',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      transition: 'all 0.15s ease'
                    }}
                    title="關閉結帳視窗 (Esc)"
                  >
                    ✕
                  </button>
                </div>
              </div>

              {/* Modal Main Form */}
              <form onSubmit={handleCheckoutSubmit} style={{
                display: 'flex',
                flex: 1,
                overflow: 'hidden',
                margin: 0
              }}>
                {/* Left Column: Order Options & Discounts */}
                <div style={{
                  flex: '1 1 45%',
                  padding: '20px 24px',
                  overflowY: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '18px',
                  borderRight: '2px solid var(--border)',
                  backgroundColor: 'var(--bg-body)'
                }}>
                  {/* Dining Options */}
                  <div>
                    <div style={{ fontSize: '1rem', fontWeight: '900', color: 'var(--text-main)', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <span>📍 用餐方式</span>
                      <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)', fontWeight: 'normal' }}>(必選)</span>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '10px' }}>
                      <button
                        type="button"
                        onClick={() => {
                          setOrderType('dine-in');
                          if (posPaymentMethods.length > 0) setSelectedPaymentMethod(posPaymentMethods[0]);
                        }}
                        style={{
                          height: '56px',
                          borderRadius: '12px',
                          border: orderType === 'dine-in' ? '3px solid var(--primary)' : '2px solid var(--border)',
                          backgroundColor: orderType === 'dine-in' ? 'var(--primary)' : 'var(--bg-card)',
                          color: orderType === 'dine-in' ? '#ffffff' : 'var(--text-main)',
                          fontWeight: '900',
                          fontSize: '1.15rem',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '8px',
                          boxShadow: orderType === 'dine-in' ? '0 4px 14px rgba(255, 107, 53, 0.35)' : 'none',
                          transition: 'all 0.15s ease'
                        }}
                      >
                        <span>🏠 內用</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setOrderType('takeout');
                          if (posPaymentMethods.length > 0) setSelectedPaymentMethod(posPaymentMethods[0]);
                        }}
                        style={{
                          height: '56px',
                          borderRadius: '12px',
                          border: orderType === 'takeout' ? '3px solid #dc2626' : '2px solid var(--border)',
                          backgroundColor: orderType === 'takeout' ? '#dc2626' : 'var(--bg-card)',
                          color: orderType === 'takeout' ? '#ffffff' : 'var(--text-main)',
                          fontWeight: '900',
                          fontSize: '1.15rem',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '8px',
                          boxShadow: orderType === 'takeout' ? '0 4px 14px rgba(220, 38, 38, 0.35)' : 'none',
                          transition: 'all 0.15s ease'
                        }}
                      >
                        <span>🥡 外帶</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setOrderType('uber');
                          setSelectedPaymentMethod('ubereats');
                          setCashReceived(String(finalTotal));
                        }}
                        style={{
                          height: '50px',
                          borderRadius: '10px',
                          border: orderType === 'uber' ? '3px solid #06C167' : '2px solid var(--border)',
                          backgroundColor: orderType === 'uber' ? '#06C167' : 'var(--bg-card)',
                          color: orderType === 'uber' ? '#ffffff' : '#06C167',
                          fontWeight: '900',
                          fontSize: '1.05rem',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '6px',
                          boxShadow: orderType === 'uber' ? '0 4px 12px rgba(6, 193, 103, 0.35)' : 'none',
                          transition: 'all 0.15s ease'
                        }}
                      >
                        <span>🛵 Uber Eats</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setOrderType('foodpanda');
                          setSelectedPaymentMethod('foodpanda');
                          setCashReceived(String(finalTotal));
                        }}
                        style={{
                          height: '50px',
                          borderRadius: '10px',
                          border: orderType === 'foodpanda' ? '3px solid #D70F64' : '2px solid var(--border)',
                          backgroundColor: orderType === 'foodpanda' ? '#D70F64' : 'var(--bg-card)',
                          color: orderType === 'foodpanda' ? '#ffffff' : '#D70F64',
                          fontWeight: '900',
                          fontSize: '1.05rem',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '6px',
                          boxShadow: orderType === 'foodpanda' ? '0 4px 12px rgba(215, 15, 100, 0.35)' : 'none',
                          transition: 'all 0.15s ease'
                        }}
                      >
                        <span>🐼 foodpanda</span>
                      </button>
                    </div>

                    {/* Table Number selector if Dine-in */}
                    {orderType === 'dine-in' && (
                      <div style={{ marginTop: '10px', padding: '10px 14px', borderRadius: '10px', backgroundColor: 'var(--bg-card)', border: '1px solid var(--border)' }}>
                        <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '6px' }}>
                          🪑 內用桌號 / 取餐牌號 (選填):
                        </div>
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                          {[1, 2, 3, 4, 5, 6, 7, 8].map(tbl => (
                            <button
                              key={tbl}
                              type="button"
                              onClick={() => setTableNumber(tableNumber === String(tbl) ? null : String(tbl))}
                              style={{
                                padding: '6px 12px',
                                borderRadius: '6px',
                                border: tableNumber === String(tbl) ? '2px solid var(--primary)' : '1px solid var(--border)',
                                backgroundColor: tableNumber === String(tbl) ? 'rgba(255, 107, 53, 0.15)' : 'var(--bg-body)',
                                color: tableNumber === String(tbl) ? 'var(--primary)' : 'var(--text-main)',
                                fontWeight: 'bold',
                                fontSize: '0.9rem',
                                cursor: 'pointer'
                              }}
                            >
                              {tbl} 桌
                            </button>
                          ))}
                          <input
                            type="text"
                            placeholder="其他桌號"
                            value={tableNumber || ''}
                            onChange={(e) => setTableNumber(e.target.value)}
                            style={{
                              width: '90px',
                              padding: '6px 8px',
                              fontSize: '0.85rem',
                              borderRadius: '6px',
                              border: '1px solid var(--border)',
                              backgroundColor: 'var(--bg-body)',
                              color: 'var(--text-main)',
                              textAlign: 'center'
                            }}
                          />
                        </div>
                      </div>
                    )}

                    {/* Delivery Order Number input if Uber/Panda */}
                    {(orderType === 'uber' || orderType === 'foodpanda') && (
                      <div style={{ marginTop: '10px', padding: '10px 14px', borderRadius: '10px', backgroundColor: 'var(--bg-card)', border: '1px solid var(--border)' }}>
                        <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: orderType === 'uber' ? '#06C167' : '#D70F64', marginBottom: '6px' }}>
                          外送單號 / 外送員備註 (選填):
                        </div>
                        <input
                          type="text"
                          placeholder="輸入平台單號後 4 碼"
                          value={custName}
                          onChange={(e) => setCustName(e.target.value)}
                          style={{
                            width: '100%',
                            padding: '8px 12px',
                            fontSize: '0.95rem',
                            borderRadius: '8px',
                            border: '1px solid var(--border)',
                            backgroundColor: 'var(--bg-body)',
                            color: 'var(--text-main)'
                          }}
                        />
                      </div>
                    )}
                  </div>

                  {/* Payment Method */}
                  {orderType !== 'uber' && orderType !== 'foodpanda' && (
                    <div>
                      <div style={{ fontSize: '1rem', fontWeight: '900', color: 'var(--text-main)', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span>💰 支付方式</span>
                        <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)', fontWeight: 'normal' }}>(必選)</span>
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '10px' }}>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedPaymentMethod('現金');
                            if (!cashReceived || cashReceived === '0') {
                              setCashReceived(String(finalTotal));
                            }
                          }}
                          style={{
                            height: '56px',
                            borderRadius: '12px',
                            border: isCash ? '3px solid #16a34a' : '2px solid var(--border)',
                            backgroundColor: isCash ? '#16a34a' : 'var(--bg-card)',
                            color: isCash ? '#ffffff' : 'var(--text-main)',
                            fontWeight: '900',
                            fontSize: '1.1rem',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '8px',
                            boxShadow: isCash ? '0 4px 14px rgba(22, 163, 74, 0.35)' : 'none',
                            transition: 'all 0.15s ease'
                          }}
                        >
                          <span>💵 現金支付</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setSelectedPaymentMethod('LINE Pay');
                            setCashReceived(String(finalTotal));
                          }}
                          style={{
                            height: '56px',
                            borderRadius: '12px',
                            border: (!isCash && (selectedPaymentMethod === 'LINE Pay' || selectedPaymentMethod === 'linepay')) ? '3px solid #06C167' : '2px solid var(--border)',
                            backgroundColor: (!isCash && (selectedPaymentMethod === 'LINE Pay' || selectedPaymentMethod === 'linepay')) ? '#06C167' : 'var(--bg-card)',
                            color: (!isCash && (selectedPaymentMethod === 'LINE Pay' || selectedPaymentMethod === 'linepay')) ? '#ffffff' : 'var(--text-main)',
                            fontWeight: '900',
                            fontSize: '1.1rem',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '8px',
                            boxShadow: (!isCash && (selectedPaymentMethod === 'LINE Pay' || selectedPaymentMethod === 'linepay')) ? '0 4px 14px rgba(6, 193, 103, 0.35)' : 'none',
                            transition: 'all 0.15s ease'
                          }}
                        >
                          <span>🟢 LINE Pay</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setSelectedPaymentMethod('TWQR');
                            setCashReceived(String(finalTotal));
                          }}
                          style={{
                            height: '56px',
                            borderRadius: '12px',
                            border: (!isCash && (selectedPaymentMethod === 'TWQR' || selectedPaymentMethod === 'twqr' || selectedPaymentMethod === '台灣 Pay')) ? '3px solid #2563eb' : '2px solid var(--border)',
                            backgroundColor: (!isCash && (selectedPaymentMethod === 'TWQR' || selectedPaymentMethod === 'twqr' || selectedPaymentMethod === '台灣 Pay')) ? '#2563eb' : 'var(--bg-card)',
                            color: (!isCash && (selectedPaymentMethod === 'TWQR' || selectedPaymentMethod === 'twqr' || selectedPaymentMethod === '台灣 Pay')) ? '#ffffff' : 'var(--text-main)',
                            fontWeight: '900',
                            fontSize: '1.1rem',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '8px',
                            boxShadow: (!isCash && (selectedPaymentMethod === 'TWQR' || selectedPaymentMethod === 'twqr' || selectedPaymentMethod === '台灣 Pay')) ? '0 4px 14px rgba(37, 99, 235, 0.35)' : 'none',
                            transition: 'all 0.15s ease'
                          }}
                        >
                          <span>🏦 TWQR / 台灣Pay</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setSelectedPaymentMethod('信用卡');
                            setCashReceived(String(finalTotal));
                          }}
                          style={{
                            height: '56px',
                            borderRadius: '12px',
                            border: (!isCash && selectedPaymentMethod !== 'LINE Pay' && selectedPaymentMethod !== 'linepay' && selectedPaymentMethod !== 'TWQR' && selectedPaymentMethod !== 'twqr' && selectedPaymentMethod !== '台灣 Pay') ? '3px solid #6366f1' : '2px solid var(--border)',
                            backgroundColor: (!isCash && selectedPaymentMethod !== 'LINE Pay' && selectedPaymentMethod !== 'linepay' && selectedPaymentMethod !== 'TWQR' && selectedPaymentMethod !== 'twqr' && selectedPaymentMethod !== '台灣 Pay') ? '#6366f1' : 'var(--bg-card)',
                            color: (!isCash && selectedPaymentMethod !== 'LINE Pay' && selectedPaymentMethod !== 'linepay' && selectedPaymentMethod !== 'TWQR' && selectedPaymentMethod !== 'twqr' && selectedPaymentMethod !== '台灣 Pay') ? '#ffffff' : 'var(--text-main)',
                            fontWeight: '900',
                            fontSize: '1.05rem',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '6px',
                            boxShadow: (!isCash && selectedPaymentMethod !== 'LINE Pay' && selectedPaymentMethod !== 'linepay' && selectedPaymentMethod !== 'TWQR' && selectedPaymentMethod !== 'twqr' && selectedPaymentMethod !== '台灣 Pay') ? '0 4px 14px rgba(99, 102, 241, 0.35)' : 'none',
                            transition: 'all 0.15s ease'
                          }}
                        >
                          <span>💳 其他電支 / 刷卡</span>
                        </button>
                      </div>

                      {/* Sub-options for other electronic methods */}
                      {(!isCash && selectedPaymentMethod !== 'LINE Pay' && selectedPaymentMethod !== 'linepay' && selectedPaymentMethod !== 'TWQR' && selectedPaymentMethod !== 'twqr' && selectedPaymentMethod !== '台灣 Pay') && (
                        <div style={{ marginTop: '8px', display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          {['信用卡', '街口支付', '悠遊卡', '線上付'].map(m => (
                            <button
                              key={m}
                              type="button"
                              onClick={() => setSelectedPaymentMethod(m)}
                              style={{
                                padding: '4px 10px',
                                borderRadius: '6px',
                                border: selectedPaymentMethod === m ? '2px solid #6366f1' : '1px solid var(--border)',
                                backgroundColor: selectedPaymentMethod === m ? 'rgba(99, 102, 241, 0.15)' : 'var(--bg-card)',
                                color: selectedPaymentMethod === m ? '#6366f1' : 'var(--text-main)',
                                fontWeight: 'bold',
                                fontSize: '0.8rem',
                                cursor: 'pointer'
                              }}
                            >
                              {m}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Discounts */}
                  <div>
                    <div style={{ fontSize: '0.95rem', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '8px' }}>
                      🏷️ 折扣與折讓 (選填)
                    </div>
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={() => { setDiscountType('none'); setDiscountValue(0); }}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '6px',
                          border: discountType === 'none' ? '2px solid var(--primary)' : '1px solid var(--border)',
                          backgroundColor: discountType === 'none' ? 'rgba(255, 107, 53, 0.15)' : 'var(--bg-card)',
                          color: discountType === 'none' ? 'var(--primary)' : 'var(--text-main)',
                          fontWeight: 'bold',
                          fontSize: '0.85rem',
                          cursor: 'pointer'
                        }}
                      >
                        原價無折讓
                      </button>
                      <button
                        type="button"
                        onClick={() => { setDiscountType('amount'); setDiscountValue(5); }}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '6px',
                          border: discountType === 'amount' && discountValue === 5 ? '2px solid var(--primary)' : '1px solid var(--border)',
                          backgroundColor: discountType === 'amount' && discountValue === 5 ? 'var(--primary)' : 'var(--bg-card)',
                          color: discountType === 'amount' && discountValue === 5 ? '#fff' : 'var(--text-main)',
                          fontWeight: 'bold',
                          fontSize: '0.85rem',
                          cursor: 'pointer'
                        }}
                      >
                        -5 元
                      </button>
                      <button
                        type="button"
                        onClick={() => { setDiscountType('amount'); setDiscountValue(10); }}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '6px',
                          border: discountType === 'amount' && discountValue === 10 ? '2px solid var(--primary)' : '1px solid var(--border)',
                          backgroundColor: discountType === 'amount' && discountValue === 10 ? 'var(--primary)' : 'var(--bg-card)',
                          color: discountType === 'amount' && discountValue === 10 ? '#fff' : 'var(--text-main)',
                          fontWeight: 'bold',
                          fontSize: '0.85rem',
                          cursor: 'pointer'
                        }}
                      >
                        -10 元
                      </button>
                      <button
                        type="button"
                        onClick={() => { setDiscountType('percent'); setDiscountValue(10); }}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '6px',
                          border: discountType === 'percent' && discountValue === 10 ? '2px solid var(--primary)' : '1px solid var(--border)',
                          backgroundColor: discountType === 'percent' && discountValue === 10 ? 'var(--primary)' : 'var(--bg-card)',
                          color: discountType === 'percent' && discountValue === 10 ? '#fff' : 'var(--text-main)',
                          fontWeight: 'bold',
                          fontSize: '0.85rem',
                          cursor: 'pointer'
                        }}
                      >
                        9 折優惠
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const amt = prompt("請輸入折讓金額 (元)：");
                          if (amt !== null && amt !== '') {
                            setDiscountType('amount');
                            setDiscountValue(parseInt(amt) || 0);
                          }
                        }}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '6px',
                          border: discountType === 'amount' && discountValue !== 5 && discountValue !== 10 && discountValue > 0 ? '2px solid var(--primary)' : '1px solid var(--border)',
                          backgroundColor: discountType === 'amount' && discountValue !== 5 && discountValue !== 10 && discountValue > 0 ? 'var(--primary)' : 'var(--bg-card)',
                          color: discountType === 'amount' && discountValue !== 5 && discountValue !== 10 && discountValue > 0 ? '#fff' : 'var(--text-main)',
                          fontWeight: 'bold',
                          fontSize: '0.85rem',
                          cursor: 'pointer'
                        }}
                      >
                        自訂折抵 $
                      </button>
                    </div>
                  </div>
                </div>

                {/* Right Column: Numeric Keypad & Change OR Online Payment Confirmation */}
                <div style={{
                  flex: '1 1 55%',
                  padding: '20px 24px',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  backgroundColor: 'var(--bg-card)'
                }}>
                  {isCash ? (
                    /* Cash & Large Keypad Mode */
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', flex: 1 }}>
                      {/* Dual Big Display Cards: Cash Received & Change Amount */}
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '12px' }}>
                        {/* Cash Received Card */}
                        <div style={{
                          padding: '12px 16px',
                          borderRadius: '12px',
                          border: '2px solid var(--border)',
                          backgroundColor: 'var(--bg-body)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '4px'
                        }}>
                          <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>
                            實收現金 (NT$)
                          </span>
                          <div style={{
                            fontSize: '2.2rem',
                            fontWeight: '900',
                            color: 'var(--text-main)',
                            lineHeight: 1.1,
                            textAlign: 'right'
                          }}>
                            ${cashReceived || '0'}
                          </div>
                        </div>

                        {/* Change Amount Card */}
                        <div style={{
                          padding: '12px 16px',
                          borderRadius: '12px',
                          border: changeAmount >= 0 ? '2px solid #10b981' : '2px solid #ef4444',
                          backgroundColor: changeAmount >= 0 ? 'rgba(16, 185, 129, 0.08)' : 'rgba(239, 68, 68, 0.08)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '4px'
                        }}>
                          <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: changeAmount >= 0 ? '#059669' : '#dc2626' }}>
                            {changeAmount >= 0 ? '應找零錢' : '金額不足'}
                          </span>
                          <div style={{
                            fontSize: '2.2rem',
                            fontWeight: '900',
                            color: changeAmount >= 0 ? '#16a34a' : '#ef4444',
                            lineHeight: 1.1,
                            textAlign: 'right'
                          }}>
                            ${changeAmount >= 0 ? changeAmount : Math.abs(changeAmount)}
                          </div>
                        </div>
                      </div>

                      {/* Quick Cash Presets */}
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <button
                          type="button"
                          onClick={() => setCashReceived(String(finalTotal))}
                          style={{
                            flex: 1.5,
                            height: '46px',
                            borderRadius: '8px',
                            border: 'none',
                            background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                            color: '#ffffff',
                            fontWeight: '900',
                            fontSize: '1.1rem',
                            cursor: 'pointer',
                            boxShadow: '0 3px 10px rgba(16, 185, 129, 0.35)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '6px'
                          }}
                        >
                          <span>剛好收足</span>
                          <span style={{ backgroundColor: 'rgba(255,255,255,0.25)', padding: '2px 6px', borderRadius: '4px' }}>
                            ${finalTotal}
                          </span>
                        </button>

                        {['100', '200', '500', '1000'].map(amt => (
                          <button
                            key={amt}
                            type="button"
                            onClick={() => setCashReceived(amt)}
                            style={{
                              flex: 1,
                              height: '46px',
                              borderRadius: '8px',
                              border: cashReceived === amt ? '2px solid var(--primary)' : '1px solid var(--border)',
                              backgroundColor: cashReceived === amt ? 'rgba(255, 107, 53, 0.15)' : 'var(--bg-body)',
                              color: cashReceived === amt ? 'var(--primary)' : 'var(--text-main)',
                              fontWeight: '900',
                              fontSize: '1.05rem',
                              cursor: 'pointer'
                            }}
                          >
                            ${amt}
                          </button>
                        ))}
                      </div>

                      {/* Giant Numeric Touch Keypad (3x4) */}
                      <div style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(3, 1fr)',
                        gap: '8px',
                        flex: 1
                      }}>
                        {[7, 8, 9, 4, 5, 6, 1, 2, 3].map(num => (
                          <button
                            key={num}
                            type="button"
                            onClick={() => {
                              setCashReceived(prev => {
                                const next = prev + String(num);
                                return next.length > 8 ? prev : next;
                              });
                            }}
                            style={{
                              height: '56px',
                              fontSize: '1.65rem',
                              fontWeight: '900',
                              borderRadius: '8px',
                              border: '1px solid var(--border)',
                              backgroundColor: 'var(--bg-body)',
                              color: 'var(--text-main)',
                              cursor: 'pointer',
                              boxShadow: 'var(--shadow-sm)'
                            }}
                          >
                            {num}
                          </button>
                        ))}
                        <button
                          type="button"
                          onClick={() => {
                            setCashReceived(prev => {
                              const next = prev + '00';
                              return next.length > 8 ? prev : next;
                            });
                          }}
                          style={{
                            height: '56px',
                            fontSize: '1.4rem',
                            fontWeight: '900',
                            borderRadius: '8px',
                            border: '1px solid var(--border)',
                            backgroundColor: 'var(--bg-body)',
                            color: 'var(--text-main)',
                            cursor: 'pointer'
                          }}
                        >
                          00
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setCashReceived(prev => {
                              const next = prev + '0';
                              return next.length > 8 ? prev : next;
                            });
                          }}
                          style={{
                            height: '56px',
                            fontSize: '1.65rem',
                            fontWeight: '900',
                            borderRadius: '8px',
                            border: '1px solid var(--border)',
                            backgroundColor: 'var(--bg-body)',
                            color: 'var(--text-main)',
                            cursor: 'pointer'
                          }}
                        >
                          0
                        </button>
                        <button
                          type="button"
                          onClick={() => setCashReceived(prev => prev.slice(0, -1))}
                          style={{
                            height: '56px',
                            fontSize: '1.4rem',
                            fontWeight: '900',
                            borderRadius: '8px',
                            border: '1px solid #ef4444',
                            backgroundColor: 'rgba(239, 68, 68, 0.08)',
                            color: '#ef4444',
                            cursor: 'pointer'
                          }}
                          title="清除一位數"
                        >
                          ⌫ 退格
                        </button>
                      </div>
                    </div>
                  ) : (
                    /* Online / Delivery Payment Confirmation Mode */
                    <div style={{
                      flex: 1,
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '12px',
                      padding: '20px',
                      borderRadius: '16px',
                      backgroundColor: 'var(--bg-body)',
                      border: '2px dashed var(--border)',
                      textAlign: 'center'
                    }}>
                      <div style={{
                        width: '64px',
                        height: '64px',
                        borderRadius: '50%',
                        backgroundColor: (selectedPaymentMethod === 'LINE Pay' || selectedPaymentMethod === 'linepay') ? 'rgba(6, 193, 103, 0.15)' : ((selectedPaymentMethod === 'TWQR' || selectedPaymentMethod === 'twqr') ? 'rgba(37, 99, 235, 0.15)' : 'rgba(99, 102, 241, 0.15)'),
                        color: (selectedPaymentMethod === 'LINE Pay' || selectedPaymentMethod === 'linepay') ? '#06C167' : ((selectedPaymentMethod === 'TWQR' || selectedPaymentMethod === 'twqr') ? '#2563eb' : '#6366f1'),
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: '2.2rem'
                      }}>
                        {(selectedPaymentMethod === 'LINE Pay' || selectedPaymentMethod === 'linepay') ? '🟢' : ((selectedPaymentMethod === 'TWQR' || selectedPaymentMethod === 'twqr') ? '🏦' : '📱')}
                      </div>
                      <div>
                        <h3 style={{ fontSize: '1.3rem', fontWeight: '900', margin: '0 0 4px 0', color: 'var(--text-main)' }}>
                          {orderType === 'uber' ? 'Uber Eats 平台線上扣款' : (orderType === 'foodpanda' ? 'foodpanda 平台線上扣款' : `以【${selectedPaymentMethod}】支付`)}
                        </h3>
                        <div style={{ fontSize: '0.85rem', color: '#16a34a', fontWeight: 'bold' }}>
                          ⚡ 免找零 · 款項不入錢箱現金 (取代現金缺口)
                        </div>
                      </div>

                      <div style={{
                        fontSize: '1.8rem',
                        fontWeight: '900',
                        color: 'var(--primary)',
                        backgroundColor: 'var(--bg-card)',
                        padding: '6px 24px',
                        borderRadius: '10px',
                        border: '1px solid var(--border)'
                      }}>
                        實收 NT$ {finalTotal}
                      </div>

                      {/* 電子支付末5碼 / 收款註記 (選填) */}
                      {orderType !== 'uber' && orderType !== 'foodpanda' && (
                        <div style={{ width: '100%', maxWidth: '360px', marginTop: '6px', textAlign: 'left' }}>
                          <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '4px' }}>
                            📝 收款註記 / 交易末5碼 (選填):
                          </label>
                          <input
                            type="text"
                            value={paymentNote}
                            onChange={(e) => setPaymentNote(e.target.value)}
                            placeholder={
                              (selectedPaymentMethod === 'LINE Pay' || selectedPaymentMethod === 'linepay')
                                ? '例: 89123 或手機末5碼'
                                : ((selectedPaymentMethod === 'TWQR' || selectedPaymentMethod === 'twqr') ? '例: 轉帳末5碼或授權碼' : '請輸入末5碼或備註')
                            }
                            style={{
                              width: '100%',
                              padding: '8px 12px',
                              borderRadius: '8px',
                              border: '2px solid var(--border)',
                              backgroundColor: 'var(--bg-card)',
                              fontSize: '1rem',
                              color: 'var(--text-main)',
                              fontWeight: 'bold',
                              boxSizing: 'border-box'
                            }}
                          />
                          <div style={{ display: 'flex', gap: '6px', marginTop: '6px', flexWrap: 'wrap' }}>
                            {['末5碼核對', '已掃碼', '免註記直接出單'].map(tag => (
                              <button
                                key={tag}
                                type="button"
                                onClick={() => {
                                  if (tag === '免註記直接出單') setPaymentNote('');
                                  else setPaymentNote(tag);
                                }}
                                style={{
                                  padding: '2px 8px',
                                  fontSize: '0.75rem',
                                  borderRadius: '4px',
                                  border: '1px solid var(--border)',
                                  backgroundColor: 'var(--bg-card)',
                                  color: 'var(--text-muted)',
                                  cursor: 'pointer'
                                }}
                              >
                                {tag}
                              </button>
                            ))}
                          </div>
                          <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '4px', lineHeight: '1.3' }}>
                            💡 填寫末5碼會印在熱感單據並記入日結/交班報表，方便打烊盤點精確對帳。
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Action Buttons: Cancel and Submit */}
                  <div style={{ display: 'flex', gap: '12px', marginTop: '16px', paddingTop: '12px', borderTop: '1px solid var(--border)' }}>
                    <button
                      type="button"
                      onClick={() => setIsCheckoutModalOpen(false)}
                      style={{
                        flex: 1,
                        height: '60px',
                        borderRadius: '12px',
                        border: '1px solid var(--border)',
                        backgroundColor: 'var(--bg-body)',
                        color: 'var(--text-main)',
                        fontSize: '1.15rem',
                        fontWeight: 'bold',
                        cursor: 'pointer'
                      }}
                    >
                      ⬅ 返回修改點餐
                    </button>

                    <button
                      type="submit"
                      disabled={isSubmittingOrder || (isCash && (parseFloat(cashReceived) || 0) < finalTotal)}
                      style={{
                        flex: 2,
                        height: '60px',
                        borderRadius: '12px',
                        border: 'none',
                        background: (isSubmittingOrder || (isCash && (parseFloat(cashReceived) || 0) < finalTotal))
                          ? 'var(--border)'
                          : 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                        color: (isSubmittingOrder || (isCash && (parseFloat(cashReceived) || 0) < finalTotal))
                          ? 'var(--text-muted)'
                          : '#ffffff',
                        fontSize: '1.35rem',
                        fontWeight: '900',
                        cursor: (isSubmittingOrder || (isCash && (parseFloat(cashReceived) || 0) < finalTotal))
                          ? 'not-allowed'
                          : 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '8px',
                        boxShadow: (isSubmittingOrder || (isCash && (parseFloat(cashReceived) || 0) < finalTotal))
                          ? 'none'
                          : '0 6px 20px rgba(16, 185, 129, 0.4)',
                        letterSpacing: '1px'
                      }}
                    >
                      {isSubmittingOrder ? '⏳ 正在出單送單中...' : '💸 確認結帳送單 (Enter)'}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>
        )}
        </div>
      ) : (
        /* POS Receipt Success view */
        <div style={{
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          flex: 1,
          padding: '40px 20px',
          backgroundColor: 'var(--bg-body)'
        }}>
          <div style={{
            width: '100%',
            maxWidth: '400px',
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border)',
            borderRadius: 'var(--radius-md)',
            boxShadow: 'var(--shadow-lg)',
            padding: '30px 24px',
            textAlign: 'center',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px'
          }}>
            <span style={{ fontSize: '3rem' }}>✅</span>
            <div>
              <h2 style={{ fontSize: '1.2rem', fontWeight: 'bold', margin: '0 0 4px 0', color: 'var(--text-main)' }}>結帳送單成功！</h2>
              <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: 0 }}>訂單已寫入雲端並通知廚房製作</p>
            </div>

            {/* Receipt Summary */}
            <div style={{
              border: '1px solid var(--border)',
              borderRadius: 'var(--radius-sm)',
              padding: '16px',
              backgroundColor: 'var(--bg-body)',
              textAlign: 'left',
              fontSize: '0.8rem',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', borderBottom: '1px solid var(--border)', paddingBottom: '6px', fontWeight: 'bold' }}>
                <span>流水單號: {latestOrder?.order_number}</span>
                <span>現金支付</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>交易類型:</span>
                <strong>{latestOrder?.type === 'dine-in' ? '內用' : '現場外帶'}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>應收總額:</span>
                <strong>NT$ {latestOrder?.total}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>實收現金:</span>
                <strong>NT$ {latestOrder?.cashReceived}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', color: '#16a34a', fontWeight: 'bold', borderTop: '1px dashed var(--border)', paddingTop: '6px' }}>
                <span>找零金額:</span>
                <strong>NT$ {latestOrder?.changeAmount}</strong>
              </div>
            </div>

            {/* Print trigger */}
            <button
              type="button"
              onClick={() => {
                if (latestOrder) {
                  printReceipt(latestOrder);
                }
              }}
              style={{
                padding: '12px',
                borderRadius: 'var(--radius-sm)',
                border: '1px solid var(--primary)',
                backgroundColor: 'rgba(255, 107, 53, 0.1)',
                color: 'var(--primary)',
                fontSize: '0.9rem',
                fontWeight: 'bold',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px'
              }}
            >
              🖨️ 列印實體收據 (標準熱感應格式)
            </button>

            {/* Continue to next order */}
            <button
              onClick={handleResetPos}
              style={{
                padding: '12px',
                borderRadius: 'var(--radius-sm)',
                border: 'none',
                backgroundColor: 'var(--primary)',
                color: 'white',
                fontSize: '0.85rem',
                fontWeight: 'bold',
                cursor: 'pointer',
                boxShadow: 'var(--shadow-sm)'
              }}
            >
              繼續下一筆收銀 ➔
            </button>
          </div>
        </div>
      )}

      {/* Item Customization Modal */}
      {activeItemForModal && (
        <ItemModal 
          item={activeItemForModal}
          onClose={() => {
            setActiveItemForModal(null);
            setEditingCartItem(null);
          }}
          onAddToCart={handleAddToCartFromModal}
          condimentsAvailability={null} // POS cashier has full options
          isPos={true}
          editingCartItem={editingCartItem}
          upgradeCombos={upgradeCombos}
        />
      )}

      {/* POS EDIT SUBMITTED ORDER MODAL */}
      {editingPosOrder && (
        <div style={{
          position: 'fixed',
          top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.65)',
          backdropFilter: 'blur(3px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 11000,
          padding: '20px'
        }}>
          <div style={{
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border)',
            borderRadius: '12px',
            width: '100%',
            maxWidth: '540px',
            maxHeight: '90vh',
            overflowY: 'auto',
            padding: '24px',
            boxShadow: 'var(--shadow-lg)',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border)', paddingBottom: '12px' }}>
              <h3 style={{ margin: 0, fontSize: '1.1rem', fontWeight: 'bold', color: 'var(--primary)' }}>
                ✏️ 編輯已送出訂單 (單號: {editingPosOrder.serialNum || editingPosOrder.order_number || editingPosOrder.id})
              </h3>
              <button 
                onClick={() => setEditingPosOrder(null)}
                style={{ border: 'none', background: 'none', fontSize: '1.2rem', cursor: 'pointer', color: 'var(--text-muted)' }}
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSavePosOrderEdit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ display: 'flex', gap: '12px' }}>
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>點單類型</label>
                  <select
                    value={editOrderType}
                    onChange={(e) => setEditOrderType(e.target.value)}
                    style={{ padding: '8px 10px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)' }}
                  >
                    <option value="dine-in">🍽️ 內用</option>
                    <option value="takeout">🥡 現場外帶</option>
                    <option value="delivery">🛵 外送</option>
                    <option value="uber">🛵 外送 (Uber)</option>
                    <option value="foodpanda">🐼 外送 (熊貓)</option>
                  </select>
                </div>

                {editOrderType === 'dine-in' ? (
                  <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>內用桌號</label>
                    <input 
                      type="text" 
                      value={editOrderTable}
                      onChange={(e) => setEditOrderTable(e.target.value)}
                      placeholder="例: 1, 2, 3"
                      style={{ padding: '8px 10px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)' }}
                    />
                  </div>
                ) : (
                  <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>顧客備註名稱</label>
                    <input 
                      type="text" 
                      value={editOrderCust}
                      onChange={(e) => setEditOrderCust(e.target.value)}
                      placeholder="例: 現場外帶 或 陳小姐"
                      style={{ padding: '8px 10px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)' }}
                    />
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', gap: '12px' }}>
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>應收/實收總金額 (NT$)</label>
                  <input 
                    type="number" 
                    required 
                    min="0"
                    value={editOrderTotal}
                    onChange={(e) => setEditOrderTotal(e.target.value)}
                    style={{ padding: '8px 10px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)' }}
                  />
                </div>

                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>付款方式</label>
                  <input 
                    type="text" 
                    value={editOrderPayment}
                    onChange={(e) => setEditOrderPayment(e.target.value)}
                    placeholder="例: 現金, 信用卡, LINE Pay"
                    style={{ padding: '8px 10px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)' }}
                  />
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>備註事項</label>
                <input 
                  type="text" 
                  value={editOrderRemarks}
                  onChange={(e) => setEditOrderRemarks(e.target.value)}
                  placeholder="特別說明或顧客備註"
                  style={{ padding: '8px 10px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)' }}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '6px' }}>
                <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-main)' }}>訂單品項數量調整：</label>
                {editOrderItems.map((item, idx) => (
                  <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: '8px', backgroundColor: 'var(--bg-body)', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)' }}>
                    <div style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
                      <span style={{ fontSize: '0.8rem', fontWeight: 'bold' }}>{item.name}</span>
                      {item.specs && (
                        <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                          {Array.isArray(item.specs) 
                            ? item.specs.map(s => typeof s === 'object' && s ? (s.value || `${s.name}: ${s.value}`) : String(s)).join(', ')
                            : String(item.specs)}
                        </span>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                      <button
                        type="button"
                        onClick={() => {
                          const updated = [...editOrderItems];
                          if (updated[idx].quantity > 1) {
                            updated[idx].quantity -= 1;
                            setEditOrderItems(updated);
                          }
                        }}
                        style={{ width: '24px', height: '24px', borderRadius: '4px', border: '1px solid var(--border)', cursor: 'pointer', fontWeight: 'bold' }}
                      >
                        -
                      </button>
                      <span style={{ fontSize: '0.85rem', fontWeight: 'bold', width: '24px', textAlign: 'center' }}>{item.quantity}</span>
                      <button
                        type="button"
                        onClick={() => {
                          const updated = [...editOrderItems];
                          updated[idx].quantity += 1;
                          setEditOrderItems(updated);
                        }}
                        style={{ width: '24px', height: '24px', borderRadius: '4px', border: '1px solid var(--border)', cursor: 'pointer', fontWeight: 'bold' }}
                      >
                        +
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const updated = editOrderItems.filter((_, i) => i !== idx);
                          setEditOrderItems(updated);
                        }}
                        style={{ marginLeft: '6px', border: 'none', background: 'none', color: '#ef4444', cursor: 'pointer', fontSize: '0.9rem' }}
                        title="移除此項"
                      >
                        🗑️
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '14px', borderTop: '1px solid var(--border)', paddingTop: '14px' }}>
                <button
                  type="button"
                  onClick={() => setEditingPosOrder(null)}
                  style={{ padding: '8px 16px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)', cursor: 'pointer' }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  style={{ padding: '8px 20px', borderRadius: '6px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', cursor: 'pointer' }}
                >
                  💾 儲存修改
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* WATCHED STOCK ALERT MODAL */}
      {showStockAlertModal && (
        <div className="modal-backdrop" style={{ zIndex: 1200 }}>
          <div className="modal-content" style={{ maxWidth: '480px', padding: '24px', borderRadius: '16px', boxSizing: 'border-box', textAlign: 'left' }}>
            <div className="modal-header" style={{ padding: 0, borderBottom: 'none', marginBottom: '16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ fontSize: '1.1rem', fontWeight: 'bold', margin: 0, color: '#b91c1c', display: 'flex', alignItems: 'center', gap: '6px' }}>
                ⚠️ 關注物料庫存偏低與補貨提醒
              </h3>
              <button className="close-btn" style={{ background: 'none', border: 'none', fontSize: '1.5rem', cursor: 'pointer', color: 'var(--text-muted)' }} onClick={() => setShowStockAlertModal(false)}>&times;</button>
            </div>

            <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: 0, marginBottom: '14px' }}>
              以下是已被設為「關注項目」且目前庫存低於安全警戒線或缺貨的物料，請儘速安排進貨：
            </p>

            <div style={{ maxHeight: '320px', overflowY: 'auto', border: '1px solid var(--border)', borderRadius: '8px' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.85rem' }}>
                <thead>
                  <tr style={{ backgroundColor: 'var(--bg-body)', borderBottom: '1px solid var(--border)', textAlign: 'left' }}>
                    <th style={{ padding: '8px 12px' }}>物料名稱</th>
                    <th style={{ padding: '8px 12px' }}>目前庫存</th>
                    <th style={{ padding: '8px 12px' }}>警戒值</th>
                    <th style={{ padding: '8px 12px' }}>狀態</th>
                  </tr>
                </thead>
                <tbody>
                  {watchedLowStockItems.map(item => {
                    const isOut = Number(item.qty) <= 0;
                    return (
                      <tr key={item.name} style={{ borderBottom: '1px solid var(--border)' }}>
                        <td style={{ padding: '8px 12px', fontWeight: 'bold' }}>{item.name}</td>
                        <td style={{ padding: '8px 12px', fontWeight: 'bold', color: isOut ? '#ef4444' : '#f59e0b' }}>
                          {item.qty} {item.unit}
                        </td>
                        <td style={{ padding: '8px 12px', color: 'var(--text-muted)' }}>{item.minStock} {item.unit}</td>
                        <td style={{ padding: '8px 12px' }}>
                          <span style={{
                            padding: '2px 6px',
                            borderRadius: '10px',
                            fontSize: '0.7rem',
                            fontWeight: 'bold',
                            backgroundColor: isOut ? 'rgba(239,68,68,0.15)' : 'rgba(245,158,11,0.15)',
                            color: isOut ? '#ef4444' : '#f59e0b'
                          }}>
                            {isOut ? '🔴 缺貨' : '🟡 偏低'}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '16px' }}>
              <button
                type="button"
                onClick={() => setShowStockAlertModal(false)}
                style={{ padding: '8px 18px', fontSize: '0.85rem', borderRadius: '6px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', cursor: 'pointer' }}
              >
                我知道了 (關閉)
              </button>
            </div>
          </div>
        </div>
      )}


      {/* =========================================================================
          UNIFIED POS SETTINGS MODAL (Auto-print, Kitchen ticket, Voice, Scale, Reports)
          ========================================================================= */}
      {showPosSettingsModal && (
        <div className="modal-backdrop" style={{ zIndex: 1100 }} onClick={() => setShowPosSettingsModal(false)}>
          <div className="modal-content" style={{ maxWidth: '440px', padding: '24px', borderRadius: '16px', boxSizing: 'border-box', textAlign: 'left' }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header" style={{ padding: 0, borderBottom: 'none', marginBottom: '16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ fontSize: '1.15rem', fontWeight: 'bold', margin: 0, color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '8px' }}>
                ⚙️ POS 功能與列印設定
              </h3>
              <button className="close-btn" style={{ background: 'none', border: 'none', fontSize: '1.5rem', cursor: 'pointer', color: 'var(--text-muted)' }} onClick={() => setShowPosSettingsModal(false)}>&times;</button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              {/* Section 1: Thermal Printing Options */}
              <div style={{ padding: '12px', borderRadius: '8px', backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)' }}>
                <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '10px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  🖨️ 熱感應出單機設定
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  <label style={{ fontSize: '0.85rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer', color: isAutoPrintEnabled ? '#16a34a' : 'var(--text-main)' }}>
                    <span>🖨️ 新單自動出單</span>
                    <input 
                      type="checkbox" 
                      checked={isAutoPrintEnabled} 
                      onChange={(e) => {
                        const val = e.target.checked;
                        setIsAutoPrintEnabled(val);
                        isAutoPrintEnabledRef.current = val;
                        localStorage.setItem('is_auto_print_enabled', String(val));
                      }}
                      style={{ transform: 'scale(1.2)', cursor: 'pointer' }}
                    />
                  </label>

                  <label style={{ fontSize: '0.85rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer', color: printKitchenTicket ? '#0284c7' : 'var(--text-main)' }}>
                    <span>🍳 同時列印廚房備餐切單 (雙聯)</span>
                    <input 
                      type="checkbox" 
                      checked={printKitchenTicket} 
                      onChange={(e) => {
                        const val = e.target.checked;
                        setPrintKitchenTicket(val);
                        localStorage.setItem('pos_print_kitchen_ticket', String(val));
                      }}
                      style={{ transform: 'scale(1.2)', cursor: 'pointer' }}
                    />
                  </label>

                  <div style={{ borderTop: '1px dashed var(--border)', paddingTop: '10px', marginTop: '4px' }}>
                    <div style={{ fontSize: '0.82rem', fontWeight: 'bold', marginBottom: '6px', color: 'var(--text-main)' }}>
                      📄 出單機紙張寬度：
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                      <button
                        type="button"
                        onClick={() => {
                          setPosPaperWidth('58mm');
                          localStorage.setItem('pos_paper_width', '58mm');
                          setReceiptConfig(prev => ({ ...prev, paperWidth: '58mm' }));
                        }}
                        style={{
                          padding: '8px 6px',
                          borderRadius: '8px',
                          border: posPaperWidth === '58mm' ? '2px solid #0284c7' : '1px solid var(--border)',
                          backgroundColor: posPaperWidth === '58mm' ? '#f0f9ff' : 'var(--bg-card)',
                          color: posPaperWidth === '58mm' ? '#0369a1' : 'var(--text-main)',
                          fontWeight: posPaperWidth === '58mm' ? 'bold' : 'normal',
                          fontSize: '0.78rem',
                          cursor: 'pointer'
                        }}
                      >
                        ✓ 58mm (目前門市規格)
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setPosPaperWidth('80mm');
                          localStorage.setItem('pos_paper_width', '80mm');
                          setReceiptConfig(prev => ({ ...prev, paperWidth: '80mm' }));
                        }}
                        style={{
                          padding: '8px 6px',
                          borderRadius: '8px',
                          border: posPaperWidth === '80mm' ? '2px solid #0284c7' : '1px solid var(--border)',
                          backgroundColor: posPaperWidth === '80mm' ? '#f0f9ff' : 'var(--bg-card)',
                          color: posPaperWidth === '80mm' ? '#0369a1' : 'var(--text-main)',
                          fontWeight: posPaperWidth === '80mm' ? 'bold' : 'normal',
                          fontSize: '0.78rem',
                          cursor: 'pointer'
                        }}
                      >
                        80mm (標準大票)
                      </button>
                    </div>
                    <div style={{ fontSize: '0.72rem', color: '#0369a1', marginTop: '4px' }}>
                      💡 提示：門市熱感應機為 58mm，請保持選用 58mm 可確保右側金額不被切邊。
                    </div>
                  </div>

                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', borderTop: '1px dashed var(--border)', paddingTop: '6px' }}>
                    💡 提示：開啟「同時列印廚房單」時，出單機會自動切刀分成【收據】與【廚房備餐單】兩聯。
                  </div>
                </div>
              </div>

              {/* Section 2: Voice Announcement */}
              <div style={{ padding: '12px', borderRadius: '8px', backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)' }}>
                <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '8px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <span>🗣️ 新單語音播報</span>
                  <button
                    type="button"
                    onClick={testVoiceAnnouncement}
                    style={{ padding: '3px 8px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid #10b981', backgroundColor: 'rgba(16, 185, 129, 0.1)', color: '#10b981', cursor: 'pointer', fontWeight: 'bold' }}
                  >
                    🔊 測試聲音
                  </button>
                </div>
                <label style={{ fontSize: '0.85rem', fontWeight: 'bold', display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer', color: isVoiceAnnounceEnabled ? '#10b981' : 'var(--text-main)' }}>
                  <div>
                    <div>開啟新單叮咚鈴聲與語音報單</div>
                    <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', fontWeight: 'normal' }}>關閉後將全面靜音（鈴聲與語音皆不播放）</div>
                  </div>
                  <input 
                    type="checkbox" 
                    checked={isVoiceAnnounceEnabled} 
                    onChange={(e) => {
                      const val = e.target.checked;
                      setIsVoiceAnnounceEnabled(val);
                      isVoiceAnnounceEnabledRef.current = val;
                      localStorage.setItem('is_voice_announce_enabled', String(val));
                      if (!val && typeof window !== 'undefined' && 'speechSynthesis' in window) {
                        try { window.speechSynthesis.cancel(); } catch (err) {}
                      }
                    }}
                    style={{ transform: 'scale(1.2)', cursor: 'pointer' }}
                  />
                </label>
              </div>


              {/* Section 4: Weight & Dual Pricing Customization (稱重計價與快捷鍵設定) */}
              <div style={{ padding: '12px', borderRadius: '8px', backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)' }}>
                <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  ⚖️ 稱重計價與單位自訂設定
                </div>
                
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {/* Default Weight Unit */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>預設秤重單位:</span>
                    <select
                      value={weightConfig.weightUnit || '斤'}
                      onChange={async (e) => {
                        const updated = { ...weightConfig, weightUnit: e.target.value };
                        setWeightConfig(updated);
                        localStorage.setItem('pos_weight_config', JSON.stringify(updated));
                        try {
                          const key = 'SYSTEM_SETTING_WEIGHT_CONFIG';
                          await supabase.from('menu_items').upsert([{ id: 9991, name: key, price: 0, category: 'settings', description: JSON.stringify(updated) }]);
                        } catch (err) {}
                      }}
                      style={{ padding: '4px 8px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)' }}
                    >
                      <option value="斤">台斤 (斤)</option>
                      <option value="公斤">公斤 (kg)</option>
                      <option value="公克">公克 (g)</option>
                      <option value="兩">兩</option>
                      <option value="磅">磅 (lb)</option>
                    </select>
                  </div>

                  {/* Quick Weight Presets Input */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                      <label style={{ fontSize: '0.8rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>
                        自訂快捷重量按鈕 (以逗號隔開):
                      </label>
                      <span style={{ fontSize: '0.72rem', color: 'var(--primary)' }}>
                        目前: {(weightConfig.quickWeightPresets || [0.5, 1, 1.5, 2, 3, 5]).join(', ')} {weightConfig.weightUnit || '斤'}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '6px', marginBottom: '6px' }}>
                      <input
                        type="text"
                        value={quickPresetsEditStr}
                        onChange={(e) => setQuickPresetsEditStr(e.target.value)}
                        placeholder="例如: 0.5, 1, 1.5, 2, 3, 5"
                        style={{ flex: 1, padding: '6px 8px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)' }}
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          const parsedArr = quickPresetsEditStr.split(',').map(s => parseFloat(s.trim())).filter(n => !isNaN(n) && n > 0);
                          const finalPresets = parsedArr.length > 0 ? parsedArr : [0.5, 1, 1.5, 2, 3, 5];
                          const updated = { ...weightConfig, quickWeightPresets: finalPresets };
                          setWeightConfig(updated);
                          localStorage.setItem('pos_weight_config', JSON.stringify(updated));
                          try {
                            const key = 'SYSTEM_SETTING_WEIGHT_CONFIG';
                            await supabase.from('menu_items').upsert([{ id: 9991, name: key, price: 0, category: 'settings', description: JSON.stringify(updated) }]);
                          } catch (err) {}
                          alert("✅ 快捷重量鍵已成功儲存更新！");
                        }}
                        style={{ padding: '6px 12px', fontSize: '0.78rem', backgroundColor: '#ea580c', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: 'bold' }}
                      >
                        儲存
                      </button>
                    </div>

                    {/* Quick Preset Templates */}
                    <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', alignItems: 'center', marginTop: '4px' }}>
                      <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>一鍵套用常用範本:</span>
                      {[
                        { label: '🍎 水果蔬果', val: '0.5, 1, 1.5, 2, 3, 5', unit: '斤' },
                        { label: '🥩 生鮮肉品', val: '0.5, 0.8, 1, 1.2, 1.5, 2', unit: '斤' },
                        { label: '🍵 茶葉南北貨', val: '0.25, 0.5, 0.75, 1, 2', unit: '斤' },
                        { label: '📦 大宗秤重', val: '5, 10, 15, 20, 30', unit: '公斤' }
                      ].map(tpl => (
                        <button
                          key={tpl.label}
                          type="button"
                          onClick={async () => {
                            setQuickPresetsEditStr(tpl.val);
                            const parsedArr = tpl.val.split(',').map(s => parseFloat(s.trim())).filter(n => !isNaN(n) && n > 0);
                            const updated = { ...weightConfig, quickWeightPresets: parsedArr, weightUnit: tpl.unit };
                            setWeightConfig(updated);
                            localStorage.setItem('pos_weight_config', JSON.stringify(updated));
                            try {
                              const key = 'SYSTEM_SETTING_WEIGHT_CONFIG';
                              await supabase.from('menu_items').upsert([{ id: 9991, name: key, price: 0, category: 'settings', description: JSON.stringify(updated) }]);
                            } catch (err) {}
                            alert(`已套用【${tpl.label}】快捷重量與單位範本！`);
                          }}
                          style={{
                            padding: '2px 6px',
                            fontSize: '0.7rem',
                            borderRadius: '4px',
                            border: '1px solid var(--border)',
                            backgroundColor: 'var(--bg-card)',
                            color: 'var(--text-main)',
                            cursor: 'pointer'
                          }}
                        >
                          {tpl.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Default Tare Weight Input */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>預設去皮/扣籃重 ({weightConfig.weightUnit || '斤'}):</span>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={weightConfig.defaultTare || 0}
                      onChange={async (e) => {
                        const val = parseFloat(e.target.value) || 0;
                        const updated = { ...weightConfig, defaultTare: val };
                        setWeightConfig(updated);
                        localStorage.setItem('pos_weight_config', JSON.stringify(updated));
                        try {
                          const key = 'SYSTEM_SETTING_WEIGHT_CONFIG';
                          await supabase.from('menu_items').upsert([{ id: 9991, name: key, price: 0, category: 'settings', description: JSON.stringify(updated) }]);
                        } catch (err) {}
                      }}
                      style={{ width: '80px', padding: '4px 8px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', textAlign: 'right' }}
                    />
                  </div>

                  {/* Rounding Mode */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>秤重計價抹零/取整規則:</span>
                    <select
                      value={weightConfig.roundingMode || 'round'}
                      onChange={async (e) => {
                        const updated = { ...weightConfig, roundingMode: e.target.value };
                        setWeightConfig(updated);
                        localStorage.setItem('pos_weight_config', JSON.stringify(updated));
                        try {
                          const key = 'SYSTEM_SETTING_WEIGHT_CONFIG';
                          await supabase.from('menu_items').upsert([{ id: 9991, name: key, price: 0, category: 'settings', description: JSON.stringify(updated) }]);
                        } catch (err) {}
                      }}
                      style={{ padding: '4px 8px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)' }}
                    >
                      <option value="round">四捨五入至整數元 (預設)</option>
                      <option value="floor">無條件捨去小數點</option>
                      <option value="floor5">捨去個位數至 5 或 0 (例 $218 ➔ $215)</option>
                      <option value="none">保留精確小數</option>
                    </select>
                  </div>
                </div>
              </div>

              {/* Section 3: UI Scale Control */}
              <div style={{ padding: '12px', borderRadius: '8px', backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)' }}>
                <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '8px' }}>
                  🔍 介面與按鍵文字大小
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '6px' }}>
                  {[
                    { id: 'compact', label: '標準 (預設)', desc: '右側免滾動' },
                    { id: 'medium', label: '適中 (110%)', desc: '適度放大' },
                    { id: 'large', label: '大字 (120%)', desc: '大觸控螢幕' }
                  ].map(scale => (
                    <button
                      key={scale.id}
                      type="button"
                      onClick={() => {
                        setPosUiScale(scale.id);
                        localStorage.setItem('pos_ui_scale', scale.id);
                      }}
                      style={{
                        padding: '8px 4px',
                        borderRadius: '6px',
                        border: posUiScale === scale.id ? '2px solid var(--primary)' : '1px solid var(--border)',
                        backgroundColor: posUiScale === scale.id ? 'var(--primary)' : 'var(--bg-card)',
                        color: posUiScale === scale.id ? 'white' : 'var(--text-main)',
                        fontWeight: 'bold',
                        cursor: 'pointer',
                        textAlign: 'center',
                        fontSize: '0.8rem'
                      }}
                    >
                      <div>{scale.label}</div>
                      <div style={{ fontSize: '0.65rem', opacity: 0.85 }}>{scale.desc}</div>
                    </button>
                  ))}
                </div>
              </div>

              {/* Section: Sandbox Test Environment */}
              <div style={{ padding: '12px', borderRadius: '8px', backgroundColor: '#faf5ff', border: '1px solid #d8b4fe' }}>
                <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#6b21a8', marginBottom: '6px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                  🧪 線上點餐測試環境 (沙盒模式)
                </div>
                <div style={{ fontSize: '0.78rem', color: '#7e22ce', lineHeight: '1.5', marginBottom: '10px' }}>
                  隨時開放測試下單，<strong>不受營業時間/打烊限制</strong>，測試單<strong>完全不計入日結營收與交班帳目</strong>。
                </div>
                <div style={{ display: 'flex', gap: '8px' }}>
                  <button
                    type="button"
                    onClick={() => {
                      const testUrl = `${window.location.origin}/?test=true`;
                      window.open(testUrl, '_blank');
                    }}
                    style={{
                      flex: 1,
                      padding: '8px',
                      borderRadius: '6px',
                      backgroundColor: '#9333ea',
                      color: 'white',
                      border: 'none',
                      fontSize: '0.8rem',
                      fontWeight: 'bold',
                      cursor: 'pointer'
                    }}
                  >
                    🚀 開啟測試點餐頁面
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const testUrl = `${window.location.origin}/?test=true`;
                      navigator.clipboard.writeText(testUrl);
                      alert('已複製測試環境網址：\n' + testUrl);
                    }}
                    style={{
                      padding: '8px 12px',
                      borderRadius: '6px',
                      border: '1px solid #c084fc',
                      backgroundColor: '#ffffff',
                      color: '#6b21a8',
                      fontSize: '0.8rem',
                      fontWeight: 'bold',
                      cursor: 'pointer'
                    }}
                  >
                    📋 複製連結
                  </button>
                </div>
              </div>

              {/* Section 4: Daily Closing & Shift Reports */}
              <div style={{ display: 'flex', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() => {
                    setShowPosSettingsModal(false);
                    if (window.confirm("確定要列印換班交接小票 (X-Report) 嗎？")) {
                      handlePrintShiftHandover();
                    }
                  }}
                  style={{
                    flex: 1,
                    padding: '10px',
                    borderRadius: '8px',
                    border: '1px solid var(--border)',
                    backgroundColor: 'var(--bg-card)',
                    color: 'var(--text-main)',
                    fontSize: '0.85rem',
                    fontWeight: 'bold',
                    cursor: 'pointer'
                  }}
                >
                  📋 換班對帳小票
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setShowPosSettingsModal(false);
                    handleDailyClosingAndLock();
                  }}
                  style={{
                    flex: 1,
                    padding: '10px',
                    borderRadius: '8px',
                    border: '1px solid #ef4444',
                    backgroundColor: 'rgba(239, 68, 68, 0.08)',
                    color: '#ef4444',
                    fontSize: '0.85rem',
                    fontWeight: 'bold',
                    cursor: 'pointer'
                  }}
                >
                  🏁 印日結單並收店
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Native Body Thermal Print Portal */}
      <ThermalPrintPortal printPayload={printPayload} onClose={() => setPrintPayload(null)} />
    </div>
  );
}
