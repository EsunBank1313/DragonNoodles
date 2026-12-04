import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { supabase } from '../supabaseClient';
import { formatSupabaseOrder } from './CustomerView';
import { menuItems as defaultMenuItems } from '../data/menuData';
import { printDailyClosingReport, defaultStoreProfile, defaultReceiptConfig } from '../utils/printHelpers';
import ModuleCenterModal from './ModuleCenterModal';
import { getActiveModuleSettings, isModuleEnabled } from '../utils/moduleContext';
import { resolveStoreCode, getActiveStoreCode, filterItemsByStore, filterOrdersByStore, prefixNameForStore, stripNameForStore, getStoreStorage, setStoreStorage, getStoreDisplayName } from '../utils/storeContext';
import { processBatchPendingOrders } from '../utils/inventoryDeduction.js';

// Dynamic Item & Addon Cost Calculation Engine
export const calculateItemCost = (item) => {
  if (!item) return 0;
  const name = item.name || '';
  const qty = Number(item.quantity) || 1;
  
  // 1. Check size (小碗 vs 大碗)
  let isBig = false;
  if (Array.isArray(item.specs)) {
    isBig = item.specs.some(s => {
      const val = typeof s === 'object' && s ? (s.value || s.label || '') : String(s);
      return val.includes('大碗') || val.includes('大');
    });
  } else if (typeof item.specs === 'string') {
    isBig = item.specs.includes('大碗') || item.specs.includes('大');
  }
  if (name.includes('大碗') || name.includes('(大)')) {
    isBig = true;
  }

  // 2. Base dish cost
  let baseUnitCost = 0;
  if (name.includes('清麵線')) {
    baseUnitCost = isBig ? 17 : 11;
  } else if (name.includes('蚵仔')) {
    baseUnitCost = isBig ? 36 : 28;
  } else if (name.includes('花枝羹')) {
    baseUnitCost = isBig ? 45 : 35;
  } else if (name.includes('肉羹')) {
    baseUnitCost = isBig ? 45 : 35;
  } else if (name.includes('貢丸')) {
    baseUnitCost = isBig ? 31 : 23;
  } else if (name.includes('豬肚')) {
    baseUnitCost = isBig ? 40 : 30;
  } else if (name.includes('雙腸') || name.includes('大腸')) {
    baseUnitCost = isBig ? 40 : 30;
  } else if (name.includes('綜合')) {
    baseUnitCost = isBig ? 45 : 35;
  } else if (name.includes('肉包')) {
    if (name.includes('量販') || name.includes('包(10') || name.includes('10入')) {
      baseUnitCost = 150;
    } else {
      baseUnitCost = 15;
    }
  } else if (name.includes('優格氣泡飲') || name.includes('氣泡飲')) {
    baseUnitCost = 15;
  } else if (name.includes('麥根沙士') || name.includes('A&W') || name.includes('沙士')) {
    baseUnitCost = 19;
  } else if (name.includes('辣泡菜') || name.includes('泡菜')) {
    baseUnitCost = 90;
  } else if (name.includes('要你命1000')) {
    baseUnitCost = 85;
  } else if (name.includes('要你命2000')) {
    baseUnitCost = 85;
  } else if (name.includes('要你命3000')) {
    baseUnitCost = 105;
  } else if (name.includes('要你命')) {
    baseUnitCost = 85;
  } else if (item.customizations?.cost_price !== undefined && item.customizations?.cost_price !== null) {
    baseUnitCost = Number(item.customizations.cost_price);
  } else {
    const price = Number(item.price) || (item.totalPrice ? Number(item.totalPrice) / qty : 0);
    baseUnitCost = Math.round(price * 0.45);
  }

  // 3. Addons cost
  let addonsCost = 0;
  const parseAddonCost = (addonStr) => {
    if (!addonStr) return 0;
    const str = String(addonStr);
    let cost = 0;
    if (str.includes('皮蛋')) cost += 10;
    if (str.includes('貢丸')) cost += (isBig ? 14 : 12);
    if (str.includes('蚵仔')) cost += (isBig ? 19 : 17);
    if (str.includes('雙腸') || str.includes('大腸')) cost += (isBig ? 23 : 19);
    if (str.includes('豬肚')) cost += (isBig ? 23 : 19);
    if (str.includes('花枝羹')) cost += (isBig ? 28 : 24);
    if (str.includes('肉羹')) cost += (isBig ? 28 : 24);
    return cost;
  };

  if (Array.isArray(item.specs)) {
    item.specs.forEach(s => {
      const val = typeof s === 'object' && s ? (s.value || s.label || '') : String(s);
      addonsCost += parseAddonCost(val);
    });
  } else if (typeof item.specs === 'string') {
    addonsCost += parseAddonCost(item.specs);
  }

  return (baseUnitCost + addonsCost) * qty;
};

// Standardized Item Display Name with Size (大碗 vs 小碗) Engine
export const getItemDisplayNameWithSize = (item) => {
  if (!item) return '未知品項';
  const rawName = String(item.name || '').trim();
  if (!rawName) return '未知品項';

  // 組合套餐（如包含 '+' 的複合餐點）保留套餐識別
  if (rawName.includes('+')) {
    return rawName;
  }

  // Check if it's a dish with size variations (麵線、羹、或任何帶有大/小規格品項)
  const isMeeSuaOrSoup = rawName.includes('麵線') || rawName.includes('羹');

  // 1. Check specs
  const specs = Array.isArray(item.specs) ? item.specs : (typeof item.specs === 'string' ? [item.specs] : []);
  let foundBig = false;
  let foundSmall = false;

  specs.forEach(s => {
    const val = typeof s === 'object' && s ? (s.value || s.label || s.name || '') : String(s);
    if (val.includes('大碗') || val.includes('大') || val.includes('大份')) foundBig = true;
    if (val.includes('小碗') || val.includes('小') || val.includes('小份')) foundSmall = true;
  });

  // 2. Check rawName markings (含 大份/小份 開頭與結尾)
  if (
    rawName.startsWith('大份') ||
    rawName.startsWith('大碗') ||
    rawName.includes('大碗') ||
    rawName.includes('大份') ||
    rawName.includes('(大)') ||
    rawName.includes('（大）') ||
    rawName.includes('[大]') ||
    rawName.includes('【大】') ||
    rawName.includes('- 大') ||
    rawName.includes('-大') ||
    rawName.includes(' - 大') ||
    rawName.endsWith(' 大')
  ) {
    foundBig = true;
  }

  if (
    rawName.startsWith('小份') ||
    rawName.startsWith('小碗') ||
    rawName.includes('小碗') ||
    rawName.includes('小份') ||
    rawName.includes('(小)') ||
    rawName.includes('（小）') ||
    rawName.includes('[小]') ||
    rawName.includes('【小】') ||
    rawName.includes('- 小') ||
    rawName.includes('-小') ||
    rawName.includes(' - 小') ||
    rawName.endsWith(' 小')
  ) {
    foundSmall = true;
  }

  // If not size sensitive and has no size specs or markings, return rawName
  if (!isMeeSuaOrSoup && !foundBig && !foundSmall) {
    return rawName;
  }

  // Clean base name: 剔除 大份, 小份, 大碗, 小碗, (大), (小) 等字樣
  let cleanBaseName = rawName
    .replace(/^大份\s*/, '')
    .replace(/^小份\s*/, '')
    .replace(/^大碗\s*/, '')
    .replace(/^小碗\s*/, '')
    .replace(/\s*[\(（\[【](?:大碗|小碗|大|小|大份|小份)[\)）\]】]\s*/g, '')
    .replace(/\s*-\s*(?:大碗|小碗|大|小|大份|小份)\s*/g, '')
    .replace(/\s+(?:大碗|小碗|大|小|大份|小份)$/g, '')
    .replace(/\s*(?:大份|小份|大碗|小碗)\s*$/g, '')
    .trim();

  // 若清理後為空（極端情況），還原 rawName
  if (!cleanBaseName) cleanBaseName = rawName;

  // Determine size
  if (foundBig && !foundSmall) {
    return `${cleanBaseName} (大碗)`;
  }
  if (foundSmall && !foundBig) {
    return `${cleanBaseName} (小碗)`;
  }

  // If mee-sua or soup but neither spec nor mark was found, infer from unit price
  const qty = Number(item.quantity) || 1;
  const unitPrice = (Number(item.totalPrice) && qty > 0) 
    ? (Number(item.totalPrice) / qty) 
    : (Number(item.price) || 0);

  if (cleanBaseName.includes('清麵線')) {
    return unitPrice >= 40 ? `${cleanBaseName} (大碗)` : `${cleanBaseName} (小碗)`;
  }
  if (unitPrice >= 70) {
    return `${cleanBaseName} (大碗)`;
  }
  return `${cleanBaseName} (小碗)`;
};

const defaultVendorEvalTags = [
  { id: 't1', name: '🍏 品質極佳', isGood: true },
  { id: 't2', name: '🌟 甜度高', isGood: true },
  { id: 't3', name: '⚖️ 足秤無損', isGood: true },
  { id: 't4', name: '🚚 送貨準時', isGood: true },
  { id: 't5', name: '💰 價格實惠', isGood: true },
  { id: 't6', name: '🤝 配合度高', isGood: true },
  { id: 't7', name: '⚠️ 輕微壓傷', isGood: false },
  { id: 't8', name: '🚨 損耗偏高', isGood: false },
  { id: 't9', name: '⏰ 延遲送達', isGood: false },
  { id: 't10', name: '📦 包裝破損', isGood: false }
];

export const defaultVendors = [
  {
    id: "v1",
    name: "小周",
    items: [
      { name: "紅麵線", qty: "1包", cost: 500 },
      { name: "花枝羹", qty: "1包", cost: 725 },
      { name: "肉羹", qty: "1包", cost: 650 },
      { name: "貢丸", qty: "1包", cost: 600 },
      { name: "大腸", qty: "1包", cost: 240 },
      { name: "小腸", qty: "1包", cost: 140 },
      { name: "豬肚", qty: "1包", cost: 140 },
      { name: "大紙碗", qty: "1箱", cost: 1400 },
      { name: "小紙碗", qty: "1箱", cost: 1850 },
      { name: "外帶塑膠袋", qty: "1公斤", cost: 95 },
      { name: "調味粉(三包)", qty: "1套", cost: 200 },
      { name: "泡菜", qty: "1包", cost: 125 },
      { name: "要你命1000(販售)", qty: "1罐", cost: 85 },
      { name: "要你命2000(販售)", qty: "1罐", cost: 85 },
      { name: "要你命3000(販售)", qty: "1罐", cost: 105 },
      { name: "要你命1000(商用)", qty: "1罐", cost: 550 },
      { name: "要你命2000(商用)", qty: "1罐", cost: 550 },
      { name: "要你命3000(商用)", qty: "1罐", cost: 650 },
      { name: "鮮肉包(10顆)", qty: "1包", cost: 150 }
    ]
  },
  {
    id: "v_1785304699106",
    name: "其他",
    items: [
      { name: "手套", qty: "1組", cost: 39 },
      { name: "拖鞋", qty: "1組", cost: 35 },
      { name: "洗衣粉", qty: "1包", cost: 95 },
      { name: "大蒜", qty: "1包", cost: 40 },
      { name: "內用湯匙", qty: "1組", cost: 480 },
      { name: "蚵仔", qty: "1包", cost: 90 },
      { name: "香菜", qty: "1把", cost: 35 },
      { name: "皮蛋", qty: "1顆", cost: 10 }
    ]
  },
  {
    id: "v_1788315734785",
    name: "濱江果菜市場-海鮮A",
    items: [
      { name: "蚵仔", qty: "1斤", cost: 150 }
    ]
  },
  {
    id: "v_1788315819632",
    name: "濱江果菜市場-葉菜A",
    items: [
      { name: "香菜", qty: "一把", cost: 80 },
      { name: "蒜末", qty: "一包", cost: 70 }
    ]
  }
];

export const defaultInventory = [
  { name: "調味粉(三包)", qty: 9.5, unit: "套", minStock: 8 },
  { name: "紅麵線", qty: 30.75, unit: "包", minStock: 2 },
  { name: "衛生紙", qty: 1, unit: "包", minStock: 1 },
  { name: "大腸", qty: 4, unit: "包", minStock: 3 },
  { name: "小腸", qty: 4, unit: "包", minStock: 3 },
  { name: "豬肚", qty: 15, unit: "包", minStock: 3 },
  { name: "貢丸", qty: 8, unit: "包", minStock: 1 },
  { name: "肉羹", qty: 7, unit: "包", minStock: 1 },
  { name: "花枝羹", qty: 8.5, unit: "包", minStock: 1 },
  { name: "蚵仔", qty: 11, unit: "包", minStock: 1 },
  { name: "泡菜", qty: 19, unit: "包", minStock: 2 },
  { name: "醋", qty: 6, unit: "L", minStock: 2 },
  { name: "香菜", qty: 1, unit: "把", minStock: 1 },
  { name: "皮蛋", qty: 49, unit: "顆", minStock: 10 },
  { name: "大紙碗", qty: 9, unit: "包", minStock: 5 },
  { name: "小紙碗", qty: 9, unit: "包", minStock: 5 },
  { name: "塑膠蓋", qty: 8, unit: "包", minStock: 5 },
  { name: "塑膠袋", qty: 1, unit: "份", minStock: 1 },
  { name: "收據紙捲", qty: 2, unit: "捲", minStock: 1 },
  { name: "廚房用紙", qty: 2, unit: "包", minStock: 1 },
  { name: "菜瓜布", qty: 4, unit: "片", minStock: 2 },
  { name: "雙片菜瓜布", qty: 2, unit: "片", minStock: 1 },
  { name: "洗衣粉", qty: 5, unit: "包", minStock: 0 },
  { name: "瓢根", qty: 25, unit: "包", minStock: 5 },
  { name: "拖鞋", qty: 8, unit: "組", minStock: 1 },
  { name: "手套", qty: 8, unit: "組", minStock: 1 },
  { name: "大瓷碗", qty: 12, unit: "個", minStock: 2 },
  { name: "小瓷碗", qty: 6, unit: "個", minStock: 2 },
  { name: "肉包", qty: 27, unit: "顆", minStock: 10 }
];

const RECIPES = {
  '綜合麵線': [
    { name: '紅麵線', qty: 0.1, unit: '斤' },
    { name: '滷大腸', qty: 0.04, unit: '斤' },
    { name: '豬肚', qty: 0.04, unit: '斤' },
    { name: '肉羹', qty: 0.04, unit: '斤' },
    { name: '花枝羹', qty: 0.04, unit: '斤' },
    { name: '貢丸', qty: 1, unit: '個' },
    { name: '外帶紙碗/內用清潔費', qty: 1, unit: '個' },
    { name: '免洗湯匙', qty: 1, unit: '個' }
  ],
  '大腸麵線': [
    { name: '紅麵線', qty: 0.1, unit: '斤' },
    { name: '滷大腸', qty: 0.15, unit: '斤' },
    { name: '外帶紙碗/內用清潔費', qty: 1, unit: '個' },
    { name: '免洗湯匙', qty: 1, unit: '個' }
  ],
  '豬肚麵線': [
    { name: '紅麵線', qty: 0.1, unit: '斤' },
    { name: '豬肚', qty: 0.15, unit: '斤' },
    { name: '外帶紙碗/內用清潔費', qty: 1, unit: '個' },
    { name: '免洗湯匙', qty: 1, unit: '個' }
  ],
  '肉羹麵線': [
    { name: '紅麵線', qty: 0.1, unit: '斤' },
    { name: '肉羹', qty: 0.15, unit: '斤' },
    { name: '外帶紙碗/內用清潔費', qty: 1, unit: '個' },
    { name: '免洗湯匙', qty: 1, unit: '個' }
  ],
  '花枝麵線': [
    { name: '紅麵線', qty: 0.1, unit: '斤' },
    { name: '花枝羹', qty: 0.15, unit: '斤' },
    { name: '外帶紙碗/內用清潔費', qty: 1, unit: '個' },
    { name: '免洗湯匙', qty: 1, unit: '個' }
  ],
  '貢丸麵線': [
    { name: '紅麵線', qty: 0.1, unit: '斤' },
    { name: '貢丸', qty: 2, unit: '個' },
    { name: '外帶紙碗/內用清潔費', qty: 1, unit: '個' },
    { name: '免洗湯匙', qty: 1, unit: '個' }
  ],
  '清麵線': [
    { name: '紅麵線', qty: 0.1, unit: '斤' },
    { name: '外帶紙碗/內用清潔費', qty: 1, unit: '個' },
    { name: '免洗湯匙', qty: 1, unit: '個' }
  ],
  '皮蛋豆腐': [
    { name: '皮蛋', qty: 1, unit: '個' },
    { name: '板豆腐', qty: 1, unit: '盒' }
  ],
  '黃金泡菜': [
    { name: '黃金泡菜(備料)', qty: 1, unit: '份' }
  ],
  '滷大腸': [
    { name: '滷大腸', qty: 0.3, unit: '斤' }
  ],
  '紅茶': [
    { name: '紅茶(備料)', qty: 1, unit: '杯' }
  ]
};

const mapPurchaseToInventory = (purchaseItemName) => {
  const mapping = {
    '紅麵線': '紅麵線',
    '新鮮蚵仔': '新鮮蚵仔',
    '滷大腸': '滷大腸',
    '新鮮香菜': '新鮮香菜',
    '特製辣醬': '特製辣醬',
    '大蒜/辛香料': '大蒜/辛香料',
    '桶裝瓦斯': '桶裝瓦斯',
    '其他雜物': null
  };
  if (mapping[purchaseItemName] !== undefined) {
    return mapping[purchaseItemName];
  }
  return purchaseItemName;
};

const mapPurchaseUnit = (purchaseItemName) => {
  const mapping = {
    '紅麵線': '斤',
    '新鮮蚵仔': '斤',
    '滷大腸': '斤',
    '新鮮香菜': '斤',
    '特製辣醬': '罐',
    '大蒜/辛香料': '斤',
    '桶裝瓦斯': '桶',
    '其他雜物': '個'
  };
  return mapping[purchaseItemName] || '個';
};

const defaultBatchTemplates = [
  {
    id: 'mee-sua',
    name: '🍜 招牌柴魚手工麵線',
    batchUnit: '大鍋',
    category: 'mee-sua',
    portionSpecs: [
      { label: '小碗', weight: 1.0, isBase: true },
      { label: '大碗', weight: 1.35, isBase: false }
    ],
    expectedPortions: 40,
    batchCost: 350,
    note: '以柴魚高湯與手工紅麵線慢火熬煮'
  }
];

export default function BookkeepingView({ storeCode: propStoreCode, onBackToDemo, onLogout, parentClosedDates, parentSetClosedDates }) {
  const storeCode = resolveStoreCode(propStoreCode || getActiveStoreCode());
    const [condimentsAvailability, setCondimentsAvailability] = useState({});
  const [menuItems, setMenuItems] = useState([]);
  const [selectedManageType, setSelectedManageType] = useState('general');
  const [editingCondimentName, setEditingCondimentName] = useState(null);
  const [newCondimentFormName, setNewCondimentFormName] = useState('');
  const [newCondimentFormStatus, setNewCondimentFormStatus] = useState(true);

  const handleProductSubmit = async (e) => {
    e.preventDefault();
    if (!prodName || !prodPrice) {
      alert("請輸入商品名稱與單價！");
      return;
    }

    const priceNum = parseFloat(prodPrice);
    if (isNaN(priceNum)) {
      alert("請輸入有效的單價金額！");
      return;
    }

    // Set standard mee-sua customizations or none
    let customizations = null;
    if (prodCustomization === 'mee-sua-standard') {
      customizations = {
        size: {
          title: '份量',
          type: 'radio',
          options: [
            { label: '小碗', priceChange: 0 },
            { label: '大碗', priceChange: prodName.includes('清麵線') ? 10 : 15 }
          ],
          default: '小碗'
        },
        addons: {
          title: '加料選項 (可多選)',
          type: 'checkbox',
          options: [
            { label: '大腸', priceChange: 15 },
            { label: '豬肚', priceChange: 15 },
            { label: '肉羹', priceChange: 15 },
            { label: '花枝羹', priceChange: 15 },
            { label: '貢丸', priceChange: 15 }
          ]
        },
        condiments: {
          title: '調料客製 (免加錢)',
          type: 'selects',
          options: [
            { name: '香菜', choices: ['正常', '多一點', '不要香菜'], default: '正常' },
            { name: '蒜末', choices: ['正常', '多一點', '不要蒜頭'], default: '正常' },
            { name: '烏醋', choices: ['正常', '多一點', '不要烏醋'], default: '正常' },
            { name: '辣醬', choices: ['不辣', '微辣', '中辣', '大辣'], default: '不辣' }
          ]
        },
        is_available: true
      };
    }

    const itemData = {
      name: prodName,
      category: prodCategory,
      price: priceNum,
      description: prodDescription || '',
      image: prodImage || (prodCategory === 'mee-sua' ? '/images/taiwanese_mee_sua.jpg' : '/images/spicy_kimchi.jpg'),
      customizations: customizations
    };

    try {
      if (editingItemId) {
        // Update product
        const { error } = await supabase.from('menu_items').update(itemData).eq('id', editingItemId);
        if (error) throw error;
        alert("商品編輯成功！");
      } else {
        // Add new product
        const { error } = await supabase.from('menu_items').insert([itemData]);
        if (error) throw error;
        alert("新增自訂商品上架成功！");
      }
      handleCancelEdit();
      fetchMenuItems();
    } catch (err) {
      console.error("Failed to save product in BookkeepingView:", err);
      alert("儲存商品失敗！");
    }
  };

  const handleEditProductClick = (item) => {
    setEditingItemId(item.id);
    setProdName(item.name);
    setProdCategory(item.category);
    setProdPrice(String(item.price));
    setProdDescription(item.description || '');
    setProdImage(item.image || '');
    setProdCustomization(item.customizations ? 'mee-sua-standard' : 'none');
    
    // Scroll to form
    const formEl = document.getElementById('product-edit-form');
    if (formEl) {
      formEl.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const handleCancelEdit = () => {
    setEditingItemId(null);
    setProdName('');
    setProdPrice('');
    setProdDescription('');
    setProdImage('');
    setProdCustomization('mee-sua-standard');
  };

  const handleDeleteProduct = async (itemId, itemName) => {
    if (window.confirm(`確定要將商品「${itemName}」從菜單中永久刪除嗎？`)) {
      try {
        const { error } = await supabase.from('menu_items').delete().eq('id', itemId);
        if (error) throw error;
        fetchMenuItems();
        if (editingItemId === itemId) {
          handleCancelEdit();
        }
      } catch (err) {
        console.error("Failed to delete product in BookkeepingView:", err);
        alert("刪除商品失敗！");
      }
    }
  };

  const fetchMenuItems = async () => {
    try {
      const { data, error } = await supabase.from('menu_items').select('*').order('id', { ascending: true });
      if (error) throw error;
      if (data && data.length > 0) {
        const storeItems = filterItemsByStore(data, storeCode);
        const visible = storeItems.filter(item => !item.name.startsWith('SYSTEM_SETTING_')).map(item => ({
          ...item,
          name: item.name
        }));
        setMenuItems(visible);
        
        // Load manual revenue setting
        const manualRevItem = storeItems.find(item => item.name === 'SYSTEM_SETTING_MANUAL_REVENUE');
        if (manualRevItem && manualRevItem.description) {
          try {
            const parsed = JSON.parse(manualRevItem.description);
            setManualRevenues(parsed);
          } catch (e) {
            setManualRevenues({});
          }
        } else {
          setManualRevenues({});
        }
      } else {
        setMenuItems([]);
      }
    } catch (err) {
      console.error("Failed to load from Supabase menu_items in BookkeepingView:", err);
      setMenuItems([]);
    }
  };

  const handleCondimentToggle = (name) => {
    const updated = {
      ...condimentsAvailability,
      [name]: !condimentsAvailability[name]
    };
    setCondimentsAvailability(updated);
    localStorage.setItem('condiments_availability', JSON.stringify(updated));
    window.dispatchEvent(new Event('storage'));
  };

  const handleCondimentFormSubmit = (e) => {
    e.preventDefault();
    if (!newCondimentFormName.trim()) return;
    
    const targetName = newCondimentFormName.trim();
    let updated = { ...condimentsAvailability };
    
    if (editingCondimentName) {
      if (editingCondimentName !== targetName) {
        delete updated[editingCondimentName];
      }
      updated[targetName] = newCondimentFormStatus;
      alert("佐料修改成功！");
    } else {
      if (updated[targetName] !== undefined) {
        alert("該佐料已存在！");
        return;
      }
      updated[targetName] = newCondimentFormStatus;
      alert("佐料上架成功！");
    }
    
    setCondimentsAvailability(updated);
    localStorage.setItem('condiments_availability', JSON.stringify(updated));
    window.dispatchEvent(new Event('storage'));
    setSelectedManageType('condiments');
    setEditingCondimentName(null);
    setNewCondimentFormName('');
  };

  const handleDeleteCondiment = (name) => {
    if (window.confirm(`確定要將佐料「${name}」從列表中永久刪除嗎？`)) {
      let updated = { ...condimentsAvailability };
      delete updated[name];
      setCondimentsAvailability(updated);
      localStorage.setItem('condiments_availability', JSON.stringify(updated));
      window.dispatchEvent(new Event('storage'));
    }
  };

  const handleEditCondimentClick = (name, isAvailable) => {
    setEditingCondimentName(name);
    setNewCondimentFormName(name);
    setNewCondimentFormStatus(isAvailable);
    setSelectedManageType('add-condiment');
  };

  const handleMenuItemToggle = async (itemId) => {
    const item = menuItems.find(i => i.id === itemId);
    if (!item) return;
    const currentCustomizations = item.customizations || {};
    const isCurrentlyAvailable = currentCustomizations.is_available !== false;
    const updatedCustomizations = {
      ...currentCustomizations,
      is_available: !isCurrentlyAvailable
    };

    try {
      const { error } = await supabase
        .from('menu_items')
        .update({ customizations: updatedCustomizations })
        .eq('id', itemId);
      if (error) throw error;
      setMenuItems(prev => prev.map(i => i.id === itemId ? { ...i, customizations: updatedCustomizations } : i));
    } catch (err) {
      console.error("Failed to toggle menu item in BookkeepingView:", err);
      alert("切換商品供應狀態失敗，請確認網路連線！");
    }
  };

    // Product form states
  const [editingItemId, setEditingItemId] = useState(null);
  const [prodName, setProdName] = useState('');

  // LINE Notification settings states
  const [showLineSettingsModal, setShowLineSettingsModal] = useState(false);
  const [lineSettingsType, setLineSettingsType] = useState('bot'); // 'bot', 'notify'
  const [lineBotAccessToken, setLineBotAccessToken] = useState('');
  const [lineBotUserId, setLineBotUserId] = useState('');
  const [lineNotifyToken, setLineNotifyToken] = useState('');
  const [prodCategory, setProdCategory] = useState('mee-sua');
  const [prodPrice, setProdPrice] = useState('');
  const [prodDescription, setProdDescription] = useState('');
  const [prodImage, setProdImage] = useState('');
  const [prodCustomization, setProdCustomization] = useState('mee-sua-standard');
  const [orders, setOrders] = useState([]);
  const [purchases, setPurchases] = useState([]);
  const [fixedCosts, setFixedCosts] = useState([]);
  
  const [isPurchasesOnCloud, setIsPurchasesOnCloud] = useState(false);
  const [isFixedCostsOnCloud, setIsFixedCostsOnCloud] = useState(false);
  
  // foodpanda (熊貓外送) CSV 匯入相關狀態
  const [showPandaModal, setShowPandaModal] = useState(false);
  const [pandaPreviewData, setPandaPreviewData] = useState([]);
  const [isImportingPanda, setIsImportingPanda] = useState(false);
  const [pandaImportStats, setPandaImportStats] = useState({
    totalRows: 0,
    newOrders: 0,
    existingOrders: 0,
    totalNet: 0,
    totalSubtotal: 0,
    totalComm: 0,
    dateRange: ''
  });
  const pandaFileInputRef = useRef(null);
  
  // Date Selection
    const getTodayLocalDate = () => {
    try {
      return new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
    } catch (e) {
      const d = new Date();
      const tzOffset = d.getTimezoneOffset() * 60000;
      return new Date(d.getTime() - tzOffset).toISOString().slice(0, 10);
    }
  };
  // Advanced Bookkeeping & Inventory States
  const [editingFixedCostId, setEditingFixedCostId] = useState(null);
  
  // New Inventory Item States
  const [showAddInventoryForm, setShowAddInventoryForm] = useState(false);
  const [newInvName, setNewInvName] = useState('');
  const [newInvQty, setNewInvQty] = useState('');
  const [newInvUnit, setNewInvUnit] = useState('斤');
  const [newInvMin, setNewInvMin] = useState('');
  
  // 💰 Cash Audit (現金盤點) States
  const [cashAudits, setCashAudits] = useState(() => {
    try {
      const saved = localStorage.getItem('restaurant_cash_audits');
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      return [];
    }
  });
  const [showCashAuditModal, setShowCashAuditModal] = useState(false);
  const [showCashAuditPromptModal, setShowCashAuditPromptModal] = useState(false);
  const [auditDate, setAuditDate] = useState(getTodayLocalDate());
  const [auditDrawerFloat, setAuditDrawerFloat] = useState(() => localStorage.getItem('drawer_float_default') || '3000');
  const [auditCountedCash, setAuditCountedCash] = useState('');
  const [auditDenominations, setAuditDenominations] = useState({
    d1000: '', d500: '', d200: '', d100: '', d50: '', d10: '', d5: '', d1: ''
  });
  const [showDenomCalc, setShowDenomCalc] = useState(false);
  const [auditAuditor, setAuditAuditor] = useState('店長');
  const [auditRemarks, setAuditRemarks] = useState('');
  const [editingAuditId, setEditingAuditId] = useState(null);

  // Daily prompt check for cash audit on load
  useEffect(() => {
    const todayStr = getTodayLocalDate();
    const isSkipped = localStorage.getItem('cash_audit_skip_' + todayStr) === 'true';
    const todayAudit = cashAudits.find(a => a.date === todayStr);
    if (!todayAudit && !isSkipped) {
      const timer = setTimeout(() => {
        setShowCashAuditPromptModal(true);
      }, 1000);
      return () => clearTimeout(timer);
    }
  }, [cashAudits]);

  // Recalculate counted cash from denominations
  const updateDenomAndSum = (field, val) => {
    const newDenom = { ...auditDenominations, [field]: val };
    setAuditDenominations(newDenom);
    const sum = (Number(newDenom.d1000 || 0) * 1000) +
                (Number(newDenom.d500 || 0) * 500) +
                (Number(newDenom.d200 || 0) * 200) +
                (Number(newDenom.d100 || 0) * 100) +
                (Number(newDenom.d50 || 0) * 50) +
                (Number(newDenom.d10 || 0) * 10) +
                (Number(newDenom.d5 || 0) * 5) +
                (Number(newDenom.d1 || 0) * 1);
    setAuditCountedCash(String(sum));
  };

  // Open modal for a specific date (or today)
  const handleOpenCashAuditModal = (targetDate = getTodayLocalDate()) => {
    const existing = cashAudits.find(a => a.date === targetDate);
    setAuditDate(targetDate);
    if (existing) {
      setEditingAuditId(existing.id);
      setAuditDrawerFloat(String(existing.drawerFloat ?? 3000));
      setAuditCountedCash(String(existing.countedCash ?? ''));
      setAuditDenominations(existing.denominations || { d1000: '', d500: '', d200: '', d100: '', d50: '', d10: '', d5: '', d1: '' });
      setAuditAuditor(existing.auditor || '店長');
      setAuditRemarks(existing.remarks || '');
    } else {
      setEditingAuditId(null);
      setAuditCountedCash('');
      setAuditDenominations({ d1000: '', d500: '', d200: '', d100: '', d50: '', d10: '', d5: '', d1: '' });
      setAuditRemarks('');
    }
    setShowCashAuditModal(true);
  };

  // Save cash audit record
  const handleSaveCashAudit = async () => {
    if (!auditDate) {
      alert("請選擇盤點日期！");
      return;
    }
    if (!auditCountedCash && auditCountedCash !== 0) {
      alert("請輸入實收現金總金額！");
      return;
    }

    // Get completed orders on auditDate (Identical to top summary calculation)
    const dateOrders = orders.filter(o => {
      const orderDate = new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
      return (o.status === 'completed' || o.status === 'received') && orderDate === auditDate;
    });
    const isUberOrder = (o) => (
      o.type === 'uber' || o.type === 'ubereats' || o.paymentMethod === 'ubereats' || String(o.serialNum || o.order_number || '').startsWith('U-')
    );
    const isPandaOrder = (o) => (
      o.type === 'foodpanda' || o.type === 'panda' || o.paymentMethod === 'foodpanda' || String(o.serialNum || o.order_number || '').startsWith('P-')
    );
    const isNonCash = (o) => {
      if (isUberOrder(o) || isPandaOrder(o) || o.type === 'delivery') return true;
      const pm = String(o.paymentMethod || '').toLowerCase().trim();
      if (!pm || pm === 'cash' || pm === '現金' || pm === 'counter') return false;
      return true;
    };
    const manualForDate = Number(manualRevenues[auditDate] || 0);
    const dateTotalRev = dateOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0) + manualForDate;
    const dateOnlineRev = dateOrders.filter(isNonCash).reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    const dateCashRev = dateTotalRev - dateOnlineRev;

    const counted = Number(auditCountedCash || 0);
    const floatVal = Number(auditDrawerFloat || 0);
    const netActual = counted - floatVal;
    const diff = netActual - dateCashRev;

    const auditObj = {
      id: editingAuditId || `audit_${auditDate}_${Date.now()}`,
      date: auditDate,
      timestamp: Date.now(),
      systemTotalRevenue: dateTotalRev,
      systemCashRevenue: dateCashRev,
      systemOnlineRevenue: dateOnlineRev,
      orderCount: dateOrders.length,
      drawerFloat: floatVal,
      countedCash: counted,
      netActualCash: netActual,
      difference: diff,
      denominations: { ...auditDenominations },
      auditor: auditAuditor || '店長',
      remarks: auditRemarks || ''
    };

    const updated = cashAudits.filter(a => a.date !== auditDate).concat(auditObj).sort((a, b) => b.date.localeCompare(a.date));
    setCashAudits(updated);
    localStorage.setItem('restaurant_cash_audits', JSON.stringify(updated));
    localStorage.setItem('drawer_float_default', String(floatVal));

    try {
      const auditKey = 'SYSTEM_SETTING_CASH_AUDITS';
      const { data: exist } = await supabase.from('menu_items').select('id, description').eq('name', auditKey);
      if (exist && exist.length > 0) {
        await supabase.from('menu_items').update({ description: JSON.stringify(updated) }).eq('name', auditKey);
      } else {
        await supabase.from('menu_items').insert([{ name: auditKey, price: 0, category: 'settings', description: JSON.stringify(updated) }]);
      }
    } catch (e) {
      console.error("Failed to sync cash audits to Supabase:", e);
    }

    const diffStatus = diff === 0 ? '✅ 帳實相符' : (diff > 0 ? `📈 溢收 +NT$ ${diff.toLocaleString()}` : `📉 短少 -NT$ ${Math.abs(diff).toLocaleString()}`);
    alert(`🎉 ${auditDate} 現金盤點已儲存！\n實收營業現金：NT$ ${netActual.toLocaleString()}\n系統現金營收：NT$ ${dateCashRev.toLocaleString()}\n差額核算結果：${diffStatus}`);
    setShowCashAuditModal(false);
    setEditingAuditId(null);
  };

  // Delete cash audit record
  const handleDeleteCashAudit = async (dateToDelete) => {
    if (!confirm(`確定要刪除 ${dateToDelete} 的現金盤點紀錄嗎？`)) return;
    const updated = cashAudits.filter(a => a.date !== dateToDelete);
    setCashAudits(updated);
    localStorage.setItem('restaurant_cash_audits', JSON.stringify(updated));

    try {
      const auditKey = 'SYSTEM_SETTING_CASH_AUDITS';
      await supabase.from('menu_items').update({ description: JSON.stringify(updated) }).eq('name', auditKey);
    } catch (e) {}
  };

  // Edit Vendor index state
  const [editingVendorIndex, setEditingVendorIndex] = useState(null);

  // 💡 營運費用支出 (水電瓦斯、大樓管理費、門市耗材與各項雜支)
  const defaultExpenseCategories = [
    { id: 'utilities', name: '水電瓦斯', icon: '⚡' },
    { id: 'management', name: '大樓管理費', icon: '🏢' },
    { id: 'cleaning', name: '清潔垃圾', icon: '🗑️' },
    { id: 'telecom', name: '網路電話', icon: '🌐' },
    { id: 'maintenance', name: '修繕維護', icon: '🔧' },
    { id: 'supplies', name: '包材耗材', icon: '📦' },
    { id: 'other', name: '其他雜支', icon: '🧾' }
  ];

  const quickExpenseTemplates = [
    { category: '大樓管理費', name: '大樓/店面管理費', icon: '🏢' },
    { category: '水電瓦斯', name: '台電電費', icon: '⚡' },
    { category: '水電瓦斯', name: '自來水費', icon: '💧' },
    { category: '水電瓦斯', name: '天然瓦斯費', icon: '🔥' },
    { category: '水電瓦斯', name: '叫桶裝瓦斯 (每桶)', icon: '🔥' },
    { category: '清潔垃圾', name: '門市垃圾清運清潔費', icon: '🗑️' },
    { category: '網路電話', name: '中華電信網路通訊費', icon: '🌐' },
    { category: '修繕維護', name: '冷氣/設備器具修繕保養', icon: '🔧' },
    { category: '包材耗材', name: '外帶紙碗提袋清潔雜支', icon: '📦' }
  ];

  const [expenses, setExpenses] = useState(() => {
    try {
      const saved = localStorage.getItem(`${storeCode}_restaurant_expenses`);
      return saved ? JSON.parse(saved) : [];
    } catch (e) {
      return [];
    }
  });
  const [expDate, setExpDate] = useState(() => getTodayLocalDate());
  const [expCategory, setExpCategory] = useState('水電瓦斯');
  const [expName, setExpName] = useState('');
  const [expAmount, setExpAmount] = useState('');
  const [expPaymentMethod, setExpPaymentMethod] = useState('現金');
  const [expStatus, setExpStatus] = useState('paid');
  const [expNote, setExpNote] = useState('');
  const [editingExpenseId, setEditingExpenseId] = useState(null);
  const [expenseFilterCategory, setExpenseFilterCategory] = useState('all');
  const [expenseRangeType, setExpenseRangeType] = useState('all');
    const [selectedBookkeepingDate, setSelectedBookkeepingDate] = useState(getTodayLocalDate());
  const [activeTab, setActiveTab] = useState('sales'); // 'sales', 'variable', 'fixed', 'monthly'
  const [selectedMonthlyReportMonth, setSelectedMonthlyReportMonth] = useState('all');
  const [variableCostRange, setVariableCostRange] = useState('day'); // 'day', 'week', 'month', 'all'
  
  // Manual revenues states
  const [manualRevenues, setManualRevenues] = useState({});
  const [showManualRevModal, setShowManualRevModal] = useState(false);
  const [manualRevDate, setManualRevDate] = useState(getTodayLocalDate());
  const [manualRevAmount, setManualRevAmount] = useState('');

  // Editing existing inventory settings
  const [editingInvItem, setEditingInvItem] = useState(null);
  const [editInvUnit, setEditInvUnit] = useState('');
  const [editInvMinStock, setEditInvMinStock] = useState('');
  const [editInvQty, setEditInvQty] = useState('');
  const [editInvIsWatched, setEditInvIsWatched] = useState(true);
  const [newInvIsWatched, setNewInvIsWatched] = useState(true);
  const [storeProfile, setStoreProfile] = useState(defaultStoreProfile);
  const [storeName, setStoreName] = useState(() => {
    try {
      const cached = localStorage.getItem(`${storeCode}_store_name`);
      if (cached) return cached;
    } catch (e) {}
    return getStoreDisplayName(storeCode);
  });
  const [receiptConfig, setReceiptConfig] = useState(defaultReceiptConfig);

  // Financial report date range filtering
  const [reportRangeType, setReportRangeType] = useState('30days'); // '30days', 'thisMonth', 'lastMonth', '6months', '1year', 'all', 'custom'
  const [reportCustomStartDate, setReportCustomStartDate] = useState('');
  const [reportCustomEndDate, setReportCustomEndDate] = useState(getTodayLocalDate());

  // 📊 食材成本與銷量交叉分析 (Custom Date Range Ingredient Cost & Sales Analysis)
  const [costAnalysisPreset, setCostAnalysisPreset] = useState('thisMonth');
  const [costAnalysisStartDate, setCostAnalysisStartDate] = useState(() => `${getTodayLocalDate().slice(0, 7)}-01`);
  const [costAnalysisEndDate, setCostAnalysisEndDate] = useState(() => getTodayLocalDate());
  const [expandedCostItem, setExpandedCostItem] = useState(null);
  const [costItemSearch, setCostItemSearch] = useState('');

  // ⚡ 按需歷史訂單與進貨單分批載入狀態 (On-Demand Lazy History Loading with Explicit Time Ranges)
  const oldestLoadedOrderIdRef = useRef(null);
  const oldestLoadedOrderDateRef = useRef('');
  const isFetchingMoreOrdersRef = useRef(false);
  const [oldestLoadedOrderDate, setOldestLoadedOrderDate] = useState('');
  const [isAllHistoryLoaded, setIsAllHistoryLoaded] = useState(false);
  const [isLoadingMoreOrders, setIsLoadingMoreOrders] = useState(false);

  const oldestLoadedPurchaseDateRef = useRef('');
  const isFetchingMorePurchasesRef = useRef(false);
  const [isAllPurchasesLoaded, setIsAllPurchasesLoaded] = useState(false);
  
  // Daily Closing State
  const [localClosedDates, setLocalClosedDates] = useState([]);
  const closedDates = parentClosedDates || localClosedDates;
  const setClosedDates = parentSetClosedDates || setLocalClosedDates;

  // 🏷️ Customizable Vendor Evaluation Tags & Rating States
  const [vendorEvalTags, setVendorEvalTags] = useState(() => {
    try {
      const saved = localStorage.getItem('restaurant_vendor_eval_tags');
      return saved ? JSON.parse(saved) : defaultVendorEvalTags;
    } catch (e) {
      return defaultVendorEvalTags;
    }
  });
  const [showTagManagerModal, setShowTagManagerModal] = useState(false);
  const [showModuleCenterModal, setShowModuleCenterModal] = useState(false);
  const [activeModules, setActiveModules] = useState(() => getActiveModuleSettings());
  const [isExportingBackup, setIsExportingBackup] = useState(false);
  const [newCustomTagName, setNewCustomTagName] = useState('');
  const [newCustomTagIsGood, setNewCustomTagIsGood] = useState(true);
  const [showVendorScorecard, setShowVendorScorecard] = useState(true);

  // 🍲 大單位物料換算與產能效益分析 (Batch Yield Analysis) States
  const [batchYieldTemplates, setBatchYieldTemplates] = useState(() => {
    try {
      const saved = localStorage.getItem(`${storeCode}_restaurant_batch_templates`);
      return saved ? JSON.parse(saved) : defaultBatchTemplates;
    } catch (e) {
      return defaultBatchTemplates;
    }
  });
  const [monthlyBatchLogs, setMonthlyBatchLogs] = useState(() => {
    try {
      const saved = localStorage.getItem(`${storeCode}_restaurant_monthly_batch_logs`);
      return saved ? JSON.parse(saved) : {};
    } catch (e) {
      return {};
    }
  });
  const [showBatchTemplateModal, setShowBatchTemplateModal] = useState(false);
  const [showBatchLogModal, setShowBatchLogModal] = useState(false);
  const [editingBatchTemplate, setEditingBatchTemplate] = useState(null);
  
  // Batch Log Modal & Daily Tracking Form State
  const [batchLogMonth, setBatchLogMonth] = useState(() => getTodayLocalDate().slice(0, 7));
  const [batchLogTemplateId, setBatchLogTemplateId] = useState('mee-sua');
  const [batchLogTab, setBatchLogTab] = useState('daily'); // 'daily' | 'monthly'
  const [batchLogEntryDate, setBatchLogEntryDate] = useState(() => getTodayLocalDate());
  const [batchLogEntryCount, setBatchLogEntryCount] = useState('');
  const [batchLogEntryCost, setBatchLogEntryCost] = useState('350');
  const [batchLogEntryNotes, setBatchLogEntryNotes] = useState('');
  const [batchLogCount, setBatchLogCount] = useState('');
  const [batchLogCost, setBatchLogCost] = useState('350');
  const [batchLogNotes, setBatchLogNotes] = useState('');
  const [dailyPotSavedFeedback, setDailyPotSavedFeedback] = useState(false);

  // Batch Template Form State
  const [tmplName, setTmplName] = useState('');
  const [tmplUnit, setTmplUnit] = useState('大鍋');
  const [tmplCat, setTmplCat] = useState('mee-sua');
  const [tmplSmallLabel, setTmplSmallLabel] = useState('小碗');
  const [tmplBigLabel, setTmplBigLabel] = useState('大碗');
  const [tmplBigWeight, setTmplBigWeight] = useState('1.35');
  const [tmplExpectedPortions, setTmplExpectedPortions] = useState('40');
  const [tmplCost, setTmplCost] = useState('350');
  const [tmplNote, setTmplNote] = useState('');
  const [selectedImportItemId, setSelectedImportItemId] = useState('');
  
  // ⚙️ Monthly Report Statistical Modules Visibility State
  const [monthlyReportVisibility, setMonthlyReportVisibility] = useState(() => {
    try {
      const saved = localStorage.getItem(`${storeCode}_monthly_report_visibility`) || localStorage.getItem('monthly_report_visibility');
      if (saved) return JSON.parse(saved);
    } catch (e) {}
    return {
      kpiSummary: true,        // 核心財務損益總覽
      deliveryPlatforms: true, // 門市現場 vs 外送雙平台效益分析
      batchYield: true,        // 大單位物料換算與產能效益分析 (大小碗)
      specsBreakdown: true,    // 後台商品規格銷售月統計 (大小碗/尺寸/口味)
      ingredientUsage: true,   // 各食材區間用量與採購統計
      weekdayWeekend: true,    // 平日 vs 假日 營收對比
      dayOfWeek: true,         // 週一至週日 營業熱度分佈
      monthlyLedger: true      // 歷程明細對帳表
    };
  });
  const [showReportConfigModal, setShowReportConfigModal] = useState(false);
  const [selectedSpecGroupName, setSelectedSpecGroupName] = useState('份量大小');

  // ⚙️ Save & Sync Monthly Report Visibility (Instant Auto-Save)
  const applyAndSaveMonthlyVisibility = (updater) => {
    setMonthlyReportVisibility(prev => {
      const updated = typeof updater === 'function' ? updater(prev) : updater;
      try {
        localStorage.setItem(`${storeCode}_monthly_report_visibility`, JSON.stringify(updated));
        localStorage.setItem('monthly_report_visibility', JSON.stringify(updated));
      } catch (e) {}

      (async () => {
        try {
          const settingName = prefixNameForStore('SYSTEM_SETTING_MONTHLY_REPORT_VISIBILITY', storeCode);
          const { data: exist } = await supabase.from('menu_items').select('id').eq('name', settingName);
          if (exist && exist.length > 0) {
            await supabase.from('menu_items').update({
              description: JSON.stringify(updated)
            }).eq('id', exist[0].id);
          } else {
            await supabase.from('menu_items').insert([{
              name: settingName,
              category: 'settings',
              price: 0,
              description: JSON.stringify(updated)
            }]);
          }
        } catch (err) {
          console.warn("Failed to sync monthly report visibility to cloud:", err);
        }
      })();

      return updated;
    });
  };

  // Toggle single module (Instant Auto-Save)
  const handleToggleMonthlyModule = (moduleKey, forcedVal = null) => {
    applyAndSaveMonthlyVisibility(prev => ({
      ...prev,
      [moduleKey]: forcedVal !== null ? forcedVal : !prev[moduleKey]
    }));
  };

  useEffect(() => {
    const onModulesChanged = (e) => {
      if (e.detail) setActiveModules(e.detail);
    };
    window.addEventListener('app-modules-updated', onModulesChanged);
    return () => window.removeEventListener('app-modules-updated', onModulesChanged);
  }, []);

  // Form states for purchase rating
  const [purchaseRating, setPurchaseRating] = useState(5);
  const [purchaseSelectedTags, setPurchaseSelectedTags] = useState([]);
  const [purchaseQualityNote, setPurchaseQualityNote] = useState('');

  // Form states for adding purchases (Variable Costs)
  const [purchaseDate, setPurchaseDate] = useState(selectedBookkeepingDate || '');
  const [purchaseVendor, setPurchaseVendor] = useState('');
  const [purchaseItemName, setPurchaseItemName] = useState('滷大腸');
  const [purchaseQty, setPurchaseQty] = useState('');
  const [purchaseCost, setPurchaseCost] = useState('');
  const [purchaseStatus, setPurchaseStatus] = useState('unpaid');

  // Edit Purchase States
  const [editingPurchase, setEditingPurchase] = useState(null);
  const [editPurchaseDate, setEditPurchaseDate] = useState('');
  const [editPurchaseVendor, setEditPurchaseVendor] = useState('');
  const [editPurchaseItemName, setEditPurchaseItemName] = useState('');
  const [editPurchaseQty, setEditPurchaseQty] = useState('');
  const [editPurchaseCost, setEditPurchaseCost] = useState('');
  const [editPurchaseStatus, setEditPurchaseStatus] = useState('paid');
  const [editPurchaseRating, setEditPurchaseRating] = useState(5);
  const [editPurchaseQualityNote, setEditPurchaseQualityNote] = useState('');
  const [showEditPurchaseModal, setShowEditPurchaseModal] = useState(false);

  // Inventory States
  const [isInventoryLoaded, setIsInventoryLoaded] = useState(false);
  const [inventory, setInventory] = useState(() => storeCode === 'dragon' ? defaultInventory : []);
  const [processedOrderIds, setProcessedOrderIds] = useState([]);
  const [inventoryLogs, setInventoryLogs] = useState([]);
  // Vendor Management States (V2: multi-items support)
  // Bookkeeping Order Editing State
  const [editingBookkeepingOrder, setEditingBookkeepingOrder] = useState(null);
  const [editOrderTotal, setEditOrderTotal] = useState('');
  const [editOrderType, setEditOrderType] = useState('dine-in');
  const [editOrderCust, setEditOrderCust] = useState('');
  const [editOrderPayment, setEditOrderPayment] = useState('');
  const [editOrderRemarks, setEditOrderRemarks] = useState('');
  const [editOrderCashier, setEditOrderCashier] = useState('店長 (Admin)');
  const [editOrderItems, setEditOrderItems] = useState([]);
  const [editAddItemName, setEditAddItemName] = useState('');
  const [editAddItemQty, setEditAddItemQty] = useState(1);
  const [salesViewMode, setSalesViewMode] = useState('active'); // 'active' (有效訂單) or 'deleted' (已作廢/已刪除訂單)
  const [showAllHistoryDeleted, setShowAllHistoryDeleted] = useState(false);

  const [vendors, setVendors] = useState(() => storeCode === 'dragon' ? defaultVendors : []);
  const [selectedVendorId, setSelectedVendorId] = useState('v1');
  const [selectedVendorItemIndex, setSelectedVendorItemIndex] = useState('0'); // index or 'custom'
  const [customItemName, setCustomItemName] = useState('');
  const [showVendorModal, setShowVendorModal] = useState(false);
  
  // Add Vendor form state in modal (starts with one item, but can add)
  const [newVendorName, setNewVendorName] = useState('');
  const [newVendorItems, setNewVendorItems] = useState([{ name: '紅麵線', qty: '10斤', cost: '600' }]);

  // Sync selected vendor & selected item to form inputs
  useEffect(() => {
    if (selectedVendorId && selectedVendorId !== 'manage-vendors') {
      const v = vendors.find(item => item.id === selectedVendorId);
      if (v) {
        setPurchaseVendor(v.name);
        if (selectedVendorItemIndex === 'custom') {
          setPurchaseItemName(customItemName);
        } else {
          const idx = Number(selectedVendorItemIndex);
          const item = v.items[idx];
          if (item) {
            setPurchaseItemName(item.name);
            setPurchaseQty(item.qty);
            setPurchaseCost(item.cost);
          }
        }
      }
    }
  }, [selectedVendorId, selectedVendorItemIndex, customItemName, vendors]);

  // Recalculate purchaseCost automatically when user updates purchaseQty based on default item ratio
  useEffect(() => {
    if (!purchaseQty || !selectedVendorId || selectedVendorId === 'manage-vendors') return;
    const v = vendors.find(item => item.id === selectedVendorId);
    if (!v || !v.items || selectedVendorItemIndex === 'custom') return;
    
    const defaultItem = v.items[Number(selectedVendorItemIndex)];
    if (!defaultItem || defaultItem.name !== purchaseItemName) return;
    
    const defaultQtyNum = parseFloat(defaultItem.qty.replace(/[^0-9.]/g, ''));
    const inputQtyNum = parseFloat(purchaseQty.replace(/[^0-9.]/g, ''));
    
    if (defaultQtyNum > 0 && inputQtyNum > 0 && defaultItem.cost > 0) {
      const ratio = inputQtyNum / defaultQtyNum;
      const newCost = Math.round(defaultItem.cost * ratio);
      setPurchaseCost(String(newCost));
    }
  }, [purchaseQty, selectedVendorId, selectedVendorItemIndex, purchaseItemName, vendors]);

  const handleAddVendor = (e) => {
    e.preventDefault();
    if (!newVendorName) return;
    const filteredItems = newVendorItems
      .filter(item => item.name.trim() !== '')
      .map(item => ({
        name: item.name,
        qty: item.qty || '10斤',
        cost: Number(item.cost) || 0
      }));

    if (filteredItems.length === 0) {
      alert("請至少新增一個進貨品項！");
      return;
    }

    const newV = {
      id: 'v_' + Date.now(),
      name: newVendorName,
      items: filteredItems
    };
    const updated = [...vendors, newV];
    setVendors(updated);
    localStorage.setItem('restaurant_vendors_v2', JSON.stringify(updated));
    saveVendorsToCloud(updated);
    setNewVendorName('');
    setNewVendorItems([{ name: '紅麵線', qty: '10斤', cost: '600' }]);
    setSelectedVendorId(newV.id);
    setSelectedVendorItemIndex('0');
    alert("廠商新增成功！");
  };

  const handleDeleteVendor = (id, name) => {
    if (window.confirm(`確定要刪除廠商「${name}」嗎？`)) {
      const updated = vendors.filter(v => v.id !== id);
      setVendors(updated);
      localStorage.setItem('restaurant_vendors_v2', JSON.stringify(updated));
      saveVendorsToCloud(updated);
      if (selectedVendorId === id) {
        if (updated.length > 0) {
          setSelectedVendorId(updated[0].id);
          setSelectedVendorItemIndex('0');
        } else {
          setSelectedVendorId('');
        }
      }
    }
  };
    const [adjItemName, setAdjItemName] = useState('');
  const [adjType, setAdjType] = useState('add'); // 'add', 'sub', 'set'
  const [adjQty, setAdjQty] = useState('');
  const [adjRemarks, setAdjRemarks] = useState('');

  // Form states for adding fixed costs
  const [fcName, setFcName] = useState('');
  const [fcCost, setFcCost] = useState('');
  const [fcStart, setFcStart] = useState('');
  const [fcExpiry, setFcExpiry] = useState('');

  // Helpers for fixed cost effective date range (startDate ~ expiryDate)
  const parseFixedCostStartDate = (fc) => {
    if (!fc) return '';
    if (fc.start_date) return String(fc.start_date).slice(0, 10);
    if (fc.startDate) return String(fc.startDate).slice(0, 10);
    const freq = String(fc.frequency || '');
    const m = freq.match(/start:(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : '';
  };

  const isFixedCostActiveInMonth = (fc, targetYM) => {
    if (!fc || !targetYM) return false;
    const startYM = fc.startDate ? String(fc.startDate).slice(0, 7) : '';
    const expiryYM = fc.expiryDate ? String(fc.expiryDate).slice(0, 7) : '';
    if (startYM && targetYM < startYM) return false;
    if (expiryYM && targetYM > expiryYM) return false;
    return true;
  };

  // Fixed Cost Edit Handlers
  const handleEditFixedCostClick = (fc) => {
    setEditingFixedCostId(fc.id);
    setFcName(fc.name);
    setFcCost(String(fc.cost));
    setFcStart(fc.startDate || '');
    setFcExpiry(fc.expiryDate || '');
    
    // Scroll to form
    const formEl = document.getElementById('fixed-cost-form');
    if (formEl) {
      formEl.scrollIntoView({ behavior: 'smooth' });
    }
  };

  const handleCancelEditFixedCost = () => {
    setEditingFixedCostId(null);
    setFcName('');
    setFcCost('');
    setFcStart('');
    setFcExpiry('');
  };

  // Inventory Add/Delete Handlers
  const handleAddInventoryItem = (e) => {
    e.preventDefault();
    if (!newInvName.trim()) return;
    if (inventory.some(i => i.name === newInvName.trim())) {
      alert("該庫存品項已存在！");
      return;
    }
    const newItem = {
      name: newInvName.trim(),
      qty: Number(newInvQty) || 0,
      unit: newInvUnit.trim() || '斤',
      minStock: Number(newInvMin) || 0
    };
    const updated = [...inventory, newItem];
    setInventory(updated);
    localStorage.setItem('restaurant_inventory', JSON.stringify(updated));
    setNewInvName('');
    setNewInvQty('');
    setNewInvUnit('斤');
    setNewInvMin('');
    setShowAddInventoryForm(false);
    alert("成功新增庫存品項！");
  };

  const handleDeleteInventoryItem = (name) => {
    if (window.confirm(`確定要永久刪除庫存項目「${name}」嗎？此動作將無法復原。`)) {
      const updated = inventory.filter(i => i.name !== name);
      setInventory(updated);
      localStorage.setItem('restaurant_inventory', JSON.stringify(updated));
    }
  };

  const handleMoveInventoryItem = (idx, direction) => {
    const newIdx = idx + direction;
    if (newIdx < 0 || newIdx >= inventory.length) return;
    const updated = [...inventory];
    const temp = updated[idx];
    updated[idx] = updated[newIdx];
    updated[newIdx] = temp;
    setInventory(updated);
    localStorage.setItem('restaurant_inventory', JSON.stringify(updated));
  };

  // Helper for computing date range for financial reports
  const getReportDateRange = () => {
    const today = new Date();
    const todayStr = getTodayLocalDate();
    
    if (reportRangeType === 'thisMonth') {
      const start = `${todayStr.slice(0, 7)}-01`;
      return { start, end: todayStr, label: '🗓️ 本月' };
    }
    if (reportRangeType === 'lastMonth') {
      const prevMonthDate = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const prevMonthStr = prevMonthDate.toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(0, 7);
      const lastDay = new Date(today.getFullYear(), today.getMonth(), 0).getDate();
      return { start: `${prevMonthStr}-01`, end: `${prevMonthStr}-${String(lastDay).padStart(2, '0')}`, label: `📅 上個月 (${prevMonthStr})` };
    }
    if (reportRangeType === '30days') {
      const d = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000);
      const start = d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
      return { start, end: todayStr, label: '⏱️ 近 30 天' };
    }
    if (reportRangeType === '6months') {
      const d = new Date(today.getTime() - 180 * 24 * 60 * 60 * 1000);
      const start = d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
      return { start, end: todayStr, label: '📊 近半年 (180天)' };
    }
    if (reportRangeType === '1year') {
      const d = new Date(today.getTime() - 365 * 24 * 60 * 60 * 1000);
      const start = d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
      return { start, end: todayStr, label: '📈 近一年 (365天)' };
    }
    if (reportRangeType === 'custom') {
      return { 
        start: reportCustomStartDate || '2000-01-01', 
        end: reportCustomEndDate || todayStr, 
        label: `✏️ 自訂區間 (${reportCustomStartDate || '起始'} ~ ${reportCustomEndDate || todayStr})` 
      };
    }
    if (selectedMonthlyReportMonth && selectedMonthlyReportMonth !== 'all') {
      const start = `${selectedMonthlyReportMonth}-01`;
      const end = `${selectedMonthlyReportMonth}-31`;
      return { start, end, label: `📅 ${selectedMonthlyReportMonth.replace('-', '年 ')}月` };
    }
    return { start: '2000-01-01', end: '2099-12-31', label: '🌐 全部歷史紀錄' };
  };

  // 🥬 統計指定日期區間內各食材之採購用量、次數、平均單價與成本佔比
  const computeIngredientUsageInRange = (startDate, endDate) => {
    const map = {};
    let totalCost = 0;
    let totalRecords = 0;

    (purchases || []).forEach(p => {
      if (!p || p.status === 'cancelled' || p.status === 'deleted') return;
      const d = String(p.date || '').slice(0, 10);
      if (!d || d < startDate || d > endDate) return;

      const name = String(p.itemName || p.item_name || '未知食材').trim();
      const cost = Number(p.cost) || 0;
      const rawQtyStr = String(p.quantity || p.qty || '1').trim();
      const numMatch = rawQtyStr.match(/(\d+(?:\.\d+)?)/);
      let qtyNum = numMatch ? parseFloat(numMatch[1]) : 1;
      let unit = rawQtyStr.replace(/^\s*\d+(?:\.\d+)?\s*/, '').trim();
      if (!numMatch) {
        if (rawQtyStr.startsWith('一')) {
          qtyNum = 1;
          unit = rawQtyStr.slice(1).trim();
        } else if (rawQtyStr.startsWith('半')) {
          qtyNum = 0.5;
          unit = rawQtyStr.slice(1).trim();
        }
      }
      if (!unit) unit = '份';

      totalCost += cost;
      totalRecords += 1;

      if (!map[name]) {
        map[name] = {
          name,
          totalCost: 0,
          purchaseCount: 0,
          unitTotals: {},
          vendors: new Set(),
          lastDate: d
        };
      }
      map[name].totalCost += cost;
      map[name].purchaseCount += 1;
      map[name].unitTotals[unit] = (map[name].unitTotals[unit] || 0) + qtyNum;
      if (p.vendor) map[name].vendors.add(p.vendor);
      if (d > map[name].lastDate) map[name].lastDate = d;
    });

    const list = Object.values(map).map(entry => {
      const unitEntries = Object.entries(entry.unitTotals);
      const qtyDisplay = unitEntries
        .map(([u, val]) => `${Number.isInteger(val) ? val : Number(val.toFixed(2))} ${u}`)
        .join(' + ');
      const primaryUnit = unitEntries.length === 1 ? unitEntries[0][0] : '';
      const primaryQty = unitEntries.length === 1 ? unitEntries[0][1] : 0;
      const avgUnitPrice = primaryQty > 0 ? Math.round(entry.totalCost / primaryQty) : null;
      const costShare = totalCost > 0 ? ((entry.totalCost / totalCost) * 100) : 0;
      return {
        name: entry.name,
        totalCost: entry.totalCost,
        purchaseCount: entry.purchaseCount,
        qtyDisplay,
        primaryUnit,
        primaryQty,
        avgUnitPrice,
        costShare,
        vendorsText: Array.from(entry.vendors).join('、') || '—',
        lastDate: entry.lastDate
      };
    }).sort((a, b) => b.totalCost - a.totalCost);

    return { list, totalCost, totalRecords };
  };

  // Toggle Watched status on inventory item for POS alerts
  const handleToggleWatchInventoryItem = (itemName) => {
    const updated = inventory.map(i => {
      if (i.name === itemName) {
        const isWatched = i.isWatched !== false;
        return { ...i, isWatched: !isWatched };
      }
      return i;
    });
    setInventory(updated);
    localStorage.setItem('restaurant_inventory', JSON.stringify(updated));
    const invKey = prefixNameForStore('SYSTEM_SETTING_INVENTORY', storeCode);
    supabase.from('menu_items').select('id, description').eq('name', invKey).then(({ data }) => {
      if (data && data.length > 0) {
        supabase.from('menu_items').update({ description: JSON.stringify(updated) }).eq('name', invKey);
      }
    });
  };

  // Dedicated CSV Exporter for Monthly Financial & Revenue Reports
  const handleExportMonthlyDataCSV = () => {
    const range = getReportDateRange();
    const targetReports = monthlyReports.filter(r => r.month >= range.start && r.month <= range.end);

    if (targetReports.length === 0) {
      alert("目前尚無損益對帳資料可供匯出！");
      return;
    }

    let totalRevenue = 0;
    let totalSystemRevenue = 0;
    let totalManualRevenue = 0;
    let totalVariable = 0;
    let totalExpenses = 0;
    let totalFixed = 0;

    targetReports.forEach(r => {
      totalRevenue += (Number(r.revenue) || 0);
      totalSystemRevenue += (Number(r.systemRevenue) || 0);
      totalManualRevenue += (Number(r.manualRev) || 0);
      totalVariable += (Number(r.variableCosts) || 0);
      totalExpenses += (Number(r.expenses) || 0);
    });

    const uniqueMonths = Array.from(new Set(targetReports.map(r => r.month.slice(0, 7))));
    uniqueMonths.forEach(m => {
      const activeFixed = fixedCosts.filter(fc => isFixedCostActiveInMonth(fc, m));
      totalFixed += activeFixed.reduce((sum, fc) => sum + fc.cost, 0);
    });

    const totalGrossProfit = totalRevenue - totalVariable;
    const grossMarginPercent = totalRevenue > 0 ? ((totalGrossProfit / totalRevenue) * 100) : 0;
    const netProfit = totalGrossProfit - totalFixed - totalExpenses;
    const netMarginPercent = totalRevenue > 0 ? ((netProfit / totalRevenue) * 100) : 0;

    const activeDays = targetReports.filter(r => (Number(r.revenue) || 0) > 0 || (Number(r.orderCount) || 0) > 0).map(r => r.month);
    const filteredOrders = orders.filter(o => {
      if (o.status !== 'completed' && o.status !== 'received') return false;
      const orderDate = new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
      return activeDays.includes(orderDate);
    });
    const totalOrdersCount = filteredOrders.length;
    const avgOrderValue = totalOrdersCount > 0 ? Math.round(totalRevenue / totalOrdersCount) : 0;
    const avgDailyRevenue = activeDays.length > 0 ? Math.round(totalRevenue / activeDays.length) : 0;

    // Item sales breakdown (規格化分拆麵線大小碗，並將單點肉包、套餐升級大肉包、量販包統一合併為「肉包」以顆數統計)
    const itemSalesMap = {};
    filteredOrders.forEach(o => {
      const orderItems = Array.isArray(o.items) ? o.items : [];
      orderItems.forEach(item => {
        let name = getItemDisplayNameWithSize(item);
        const qty = Number(item.quantity) || 1;
        const price = Number(item.price) || (item.totalPrice ? Number(item.totalPrice) / qty : 0);
        const itemTotal = Number(item.totalPrice) || (price * qty);
        const itemCost = calculateItemCost(item);

        const specs = Array.isArray(item.specs) ? item.specs : (typeof item.specs === 'string' ? [item.specs] : []);
        const upgradeStr = JSON.stringify(item.upgradeCombo || '') + ' ' + specs.join(' ');
        const rawName = String(item.name || '').trim();

        // 1. 若為單點肉包或量販包（不含麵線主餐），一律歸戶為「肉包」並換算為實際顆數
        const isStandaloneBun = (rawName.includes('肉包') || rawName.includes('包子')) && !rawName.includes('麵線') && !rawName.includes('+');
        if (isStandaloneBun) {
          const isBulkPack = rawName.includes('量販') || rawName.includes('10顆') || rawName.includes('10入');
          const bunPieces = isBulkPack ? (qty * 10) : ((rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('兩顆')) ? qty * 2 : qty);
          const bunLabel = '肉包';
          if (!itemSalesMap[bunLabel]) {
            itemSalesMap[bunLabel] = { name: bunLabel, qty: 0, revenue: 0, cost: 0 };
          }
          itemSalesMap[bunLabel].qty += bunPieces;
          itemSalesMap[bunLabel].revenue += itemTotal;
          itemSalesMap[bunLabel].cost += (15 * bunPieces);
          return;
        }

        // 2. 拆解套餐內含之肉包（門市套餐升級或外送含肉包組合），統一併入「肉包」
        let comboBunQty = 0;
        let comboBunPrice = 0;
        let comboBunCost = 0;
        const comboBunLabel = '肉包';

        if (!rawName.includes('肉包') && !rawName.includes('包子')) {
          if (upgradeStr.includes('肉包') || upgradeStr.includes('包子')) {
            const bunMultiplier = (upgradeStr.includes('2顆') || upgradeStr.includes('(2顆)') || upgradeStr.includes('2入') || upgradeStr.includes('兩顆') || upgradeStr.includes('大肉包 2顆') || upgradeStr.includes('大肉包(2顆)')) ? 2 : 1;
            comboBunQty = qty * bunMultiplier;
            const upgradePrice = Number(item.upgradeCombo?.price) || (bunMultiplier === 2 ? 35 : 20);
            comboBunPrice = upgradePrice * qty;
            comboBunCost = 15 * comboBunQty;
          }
        } else if (rawName.includes('+') && (rawName.includes('肉包') || rawName.includes('包子'))) {
          const bunMultiplier = (rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('(2顆)')) ? 2 : 1;
          comboBunQty = qty * bunMultiplier;
          comboBunPrice = 25 * comboBunQty;
          comboBunCost = 15 * comboBunQty;
        }

        if (comboBunQty > 0) {
          if (!itemSalesMap[comboBunLabel]) {
            itemSalesMap[comboBunLabel] = { name: comboBunLabel, qty: 0, revenue: 0, cost: 0 };
          }
          itemSalesMap[comboBunLabel].qty += comboBunQty;
          itemSalesMap[comboBunLabel].revenue += comboBunPrice;
          itemSalesMap[comboBunLabel].cost += comboBunCost;

          const mainRev = Math.max(0, itemTotal - comboBunPrice);
          const mainCost = Math.max(0, itemCost - comboBunCost);
          if (!itemSalesMap[name]) {
            itemSalesMap[name] = { name, qty: 0, revenue: 0, cost: 0 };
          }
          itemSalesMap[name].qty += qty;
          itemSalesMap[name].revenue += mainRev;
          itemSalesMap[name].cost += mainCost;
        } else {
          if (!itemSalesMap[name]) {
            itemSalesMap[name] = { name, qty: 0, revenue: 0, cost: 0 };
          }
          itemSalesMap[name].qty += qty;
          itemSalesMap[name].revenue += itemTotal;
          itemSalesMap[name].cost += itemCost;
        }
      });
    });

    const itemSalesList = Object.values(itemSalesMap).map(item => {
      const grossProfit = item.revenue - item.cost;
      const grossMargin = item.revenue > 0 ? (grossProfit / item.revenue * 100) : 0;
      return { ...item, grossProfit, grossMargin };
    }).sort((a, b) => b.revenue - a.revenue);

    // Delivery & In-store Channel Breakdown
    const isUberOrder = (o) => (
      o.type === 'uber' || o.type === 'ubereats' || o.paymentMethod === 'ubereats' || String(o.serialNum || o.order_number || '').startsWith('U-')
    );
    const isPandaOrder = (o) => (
      o.type === 'foodpanda' || o.type === 'panda' || o.paymentMethod === 'foodpanda' || String(o.serialNum || o.order_number || '').startsWith('P-')
    );
    const isDeliveryOrder = (o) => isUberOrder(o) || isPandaOrder(o) || o.type === 'delivery';

    const storeOrders = filteredOrders.filter(o => !isDeliveryOrder(o));
    const uberOrders = filteredOrders.filter(isUberOrder);
    const pandaOrders = filteredOrders.filter(isPandaOrder);

    const storeRev = storeOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0) + totalManualRevenue;
    const storeCount = storeOrders.length;
    const storeAOV = storeCount > 0 ? Math.round(storeRev / storeCount) : 0;

    const uberNet = uberOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    const uberCount = uberOrders.length;
    const uberGross = uberOrders.reduce((sum, o) => {
      const orig = Number(o.items?.originalTotal) || Number(o.original_total) || 0;
      return sum + (orig > 0 ? orig : Math.round((Number(o.total) || 0) / (1 - 0.31)));
    }, 0);
    const uberFee = Math.max(0, uberGross - uberNet);
    const uberAOV = uberCount > 0 ? Math.round(uberGross / uberCount) : 0;

    const pandaNet = pandaOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    const pandaCount = pandaOrders.length;
    const pandaGross = pandaOrders.reduce((sum, o) => {
      const orig = Number(o.items?.originalTotal) || Number(o.original_total) || 0;
      return sum + (orig > 0 ? orig : Math.round((Number(o.total) || 0) / (1 - 0.35)));
    }, 0);
    const pandaFee = Math.max(0, pandaGross - pandaNet);
    const pandaAOV = pandaCount > 0 ? Math.round(pandaGross / pandaCount) : 0;

    // Mee-Sua big vs small by channel
    let storeMeeSuaBig = 0, storeMeeSuaSmall = 0;
    let uberMeeSuaBig = 0, uberMeeSuaSmall = 0;
    let pandaMeeSuaBig = 0, pandaMeeSuaSmall = 0;
    const deliveryItemSalesMap = {};

    filteredOrders.forEach(o => {
      const isU = isUberOrder(o);
      const isP = isPandaOrder(o);
      const isDeliv = isU || isP;
      const orderItems = Array.isArray(o.items) ? o.items : [];

      orderItems.forEach(item => {
        const name = getItemDisplayNameWithSize(item);
        const qty = Number(item.quantity) || 1;

        if (name.includes('麵線') || name.includes('羹')) {
          if (name.includes('(大碗)')) {
            if (isU) uberMeeSuaBig += qty;
            else if (isP) pandaMeeSuaBig += qty;
            else storeMeeSuaBig += qty;
          } else if (name.includes('(小碗)')) {
            if (isU) uberMeeSuaSmall += qty;
            else if (isP) pandaMeeSuaSmall += qty;
            else storeMeeSuaSmall += qty;
          }
        }

        if (isDeliv) {
          const rawName = String(item.name || '').trim();
          const isStandaloneBun = (rawName.includes('肉包') || rawName.includes('包子')) && !rawName.includes('麵線') && !rawName.includes('+');
          if (isStandaloneBun) {
            const isBulkPack = rawName.includes('量販') || rawName.includes('10顆') || rawName.includes('10入');
            const bunPieces = isBulkPack ? (qty * 10) : ((rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('兩顆')) ? qty * 2 : qty);
            const bunLabel = '肉包';
            if (!deliveryItemSalesMap[bunLabel]) {
              deliveryItemSalesMap[bunLabel] = { name: bunLabel, qty: 0, uberQty: 0, pandaQty: 0, revenue: 0 };
            }
            deliveryItemSalesMap[bunLabel].qty += bunPieces;
            if (isU) deliveryItemSalesMap[bunLabel].uberQty += bunPieces;
            if (isP) deliveryItemSalesMap[bunLabel].pandaQty += bunPieces;
            deliveryItemSalesMap[bunLabel].revenue += (Number(item.totalPrice) || 0);
          } else {
            if (!deliveryItemSalesMap[name]) {
              deliveryItemSalesMap[name] = { name, qty: 0, uberQty: 0, pandaQty: 0, revenue: 0 };
            }
            deliveryItemSalesMap[name].qty += qty;
            if (isU) deliveryItemSalesMap[name].uberQty += qty;
            if (isP) deliveryItemSalesMap[name].pandaQty += qty;
            deliveryItemSalesMap[name].revenue += (Number(item.totalPrice) || 0);

            if (rawName.includes('+') && (rawName.includes('肉包') || rawName.includes('包子'))) {
              const bunMultiplier = (rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('(2顆)')) ? 2 : 1;
              const bunPieces = qty * bunMultiplier;
              const bunLabel = '肉包';
              if (!deliveryItemSalesMap[bunLabel]) {
                deliveryItemSalesMap[bunLabel] = { name: bunLabel, qty: 0, uberQty: 0, pandaQty: 0, revenue: 0 };
              }
              deliveryItemSalesMap[bunLabel].qty += bunPieces;
              if (isU) deliveryItemSalesMap[bunLabel].uberQty += bunPieces;
              if (isP) deliveryItemSalesMap[bunLabel].pandaQty += bunPieces;
            }
          }
        }
      });
    });

    const deliveryTopItems = Object.values(deliveryItemSalesMap).sort((a, b) => b.qty - a.qty);

    let csv = "\uFEFF";
    csv += `龍城麵線 - 財務損益與營業額對帳報表\n`;
    csv += `統計區間, ${range.label} (${range.start} ~ ${range.end})\n`;
    csv += `匯出時間, ${new Date().toLocaleString('zh-TW', { hour12: false })}\n\n`;

    // 1. Summary KPI Section
    csv += `=== 營運財務與營業額總覽 ===\n`;
    csv += `指標項目, 金額 / 數值, 備註說明\n`;
    csv += `營業總額 (營業額), NT$ ${totalRevenue}, 統計期間全部實收營業額 (系統 + 人工補登)\n`;
    csv += `系統點餐營業額, NT$ ${totalSystemRevenue}, 由 POS 與顧客手機點餐產生之營業額\n`;
    csv += `人工補登營業額, NT$ ${totalManualRevenue}, 手動登錄之非系統營業額\n`;
    csv += `訂單總筆數, ${totalOrdersCount} 筆, 已結算之成交訂單數\n`;
    csv += `平均客單價, NT$ ${avgOrderValue}, 營業總額 ÷ 訂單總筆數\n`;
    csv += `平均每日營業額, NT$ ${avgDailyRevenue}, 營業總額 ÷ 營業天數 (${activeDays.length} 天)\n`;
    csv += `進貨食材成本, -NT$ ${totalVariable}, 原物料進貨變動支出\n`;
    csv += `營業總毛利, NT$ ${totalGrossProfit}, 毛利率: ${grossMarginPercent.toFixed(1)}%\n`;
    csv += `固定成本總額, -NT$ ${totalFixed}, 房租水電人事等固定成本\n`;
    csv += `營運淨利, NT$ ${netProfit}, 淨利率: ${netMarginPercent.toFixed(1)}%\n\n`;

    // 2. Delivery Platform Breakdown Section
    const totalAllOrders = totalOrdersCount || 1;
    const totalDelivGross = uberGross + pandaGross;
    const totalDelivFee = uberFee + pandaFee;
    const totalDelivNet = uberNet + pandaNet;
    const totalDelivCount = uberCount + pandaCount;

    csv += `=== 門市現場 vs 外送雙平台 (Uber Eats & foodpanda) 效益與抽成對帳表 ===\n`;
    csv += `銷售管道, 訂單筆數, 筆數佔比(%), 平台原價總額(NT$), 平台佣金抽成(NT$), 店家實收營業額(NT$), 平均客單價(NT$), 麵線(大碗)銷量, 麵線(小碗)銷量\n`;
    csv += `門市現場 (內用+外帶), ${storeCount}, ${((storeCount / totalAllOrders) * 100).toFixed(1)}%, NT$ ${storeRev}, NT$ 0, NT$ ${storeRev}, NT$ ${storeAOV}, ${storeMeeSuaBig} 碗, ${storeMeeSuaSmall} 碗\n`;
    csv += `Uber Eats 外送, ${uberCount}, ${((uberCount / totalAllOrders) * 100).toFixed(1)}%, NT$ ${uberGross}, -NT$ ${uberFee}, NT$ ${uberNet}, NT$ ${uberAOV}, ${uberMeeSuaBig} 碗, ${uberMeeSuaSmall} 碗\n`;
    csv += `foodpanda 熊貓外送, ${pandaCount}, ${((pandaCount / totalAllOrders) * 100).toFixed(1)}%, NT$ ${pandaGross}, -NT$ ${pandaFee}, NT$ ${pandaNet}, NT$ ${pandaAOV}, ${pandaMeeSuaBig} 碗, ${pandaMeeSuaSmall} 碗\n`;
    csv += `外送雙平台小計, ${totalDelivCount}, ${((totalDelivCount / totalAllOrders) * 100).toFixed(1)}%, NT$ ${totalDelivGross}, -NT$ ${totalDelivFee}, NT$ ${totalDelivNet}, NT$ ${totalDelivCount > 0 ? Math.round(totalDelivGross / totalDelivCount) : 0}, ${uberMeeSuaBig + pandaMeeSuaBig} 碗, ${uberMeeSuaSmall + pandaMeeSuaSmall} 碗\n\n`;

    if (deliveryTopItems.length > 0) {
      csv += `=== 外送雙平台熱銷品項與大小碗排行 ===\n`;
      csv += `排行, 品項名稱 (含大小碗), 外送總銷量, Uber Eats銷量, foodpanda銷量, 外送實收金額(NT$)\n`;
      deliveryTopItems.slice(0, 10).forEach((it, idx) => {
        csv += `${idx + 1}, ${it.name.replace(/,/g, ' ')}, ${it.qty} 份, ${it.uberQty} 份, ${it.pandaQty} 份, NT$ ${it.revenue}\n`;
      });
      csv += `\n`;
    }

    // 3. Daily Details Section
    csv += `=== 每日營業額與收支損益明細表 ===\n`;
    csv += `對帳日期, 營業總額 (營業額), 系統點餐營業額, 手動補登營業額, 訂單筆數, 食材進貨成本, 營運費用支出(水電瓦斯管理費), 固定成本分攤, 營業毛利, 毛利率(%), 營運淨利, 淨利率(%), 經營狀態\n`;
    
    targetReports.forEach(r => {
      const dayGross = r.revenue - r.variableCosts;
      const dayGrossMargin = r.revenue > 0 ? ((dayGross / r.revenue) * 100).toFixed(1) : '0.0';
      const dayNet = dayGross - r.fixedCosts - (r.expenses || 0);
      const dayNetMargin = r.revenue > 0 ? ((dayNet / r.revenue) * 100).toFixed(1) : '0.0';
      const statusStr = dayNet >= 0 ? '盈餘' : '虧損';

      csv += `${r.month},${r.revenue},${r.systemRevenue || 0},${r.manualRev || 0},${r.orderCount || 0},${r.variableCosts},${r.expenses || 0},${r.fixedCosts},${dayGross},${dayGrossMargin}%,${dayNet},${dayNetMargin}%,${statusStr}\n`;
    });

    csv += `合計/總結,${totalRevenue},${totalSystemRevenue},${totalManualRevenue},${totalOrdersCount},${totalVariable},${totalPeriodExpenses},${totalFixed},${totalGrossProfit},${grossMarginPercent.toFixed(1)}%,${netProfit},${netMarginPercent.toFixed(1)}%,\n\n`;

    // 4. Product Sales Ranking Section (含大小碗規格)
    const totalQtyAll = itemSalesList.reduce((acc, curr) => acc + curr.qty, 0);
    const totalRevAll = itemSalesList.reduce((acc, curr) => acc + curr.revenue, 0);
    csv += `=== 各餐點品項銷售與營業額排行 (麵線分拆大小碗) ===\n`;
    csv += `排行, 品項名稱 (含大小碗), 累積銷量, 銷量佔比(%), 銷售營業額(NT$), 營業額佔比(%), 食材總成本(NT$), 毛利額(NT$), 毛利率(%)\n`;
    itemSalesList.forEach((item, idx) => {
      const qPct = totalQtyAll > 0 ? ((item.qty / totalQtyAll) * 100).toFixed(1) : '0.0';
      const rPct = totalRevAll > 0 ? ((item.revenue / totalRevAll) * 100).toFixed(1) : '0.0';
      csv += `${idx + 1},${item.name.replace(/,/g, ' ')},${item.qty},${qPct}%,${item.revenue},${rPct}%,${item.cost},${item.grossProfit},${item.grossMargin.toFixed(1)}%\n`;
    });

    // 5. Ingredient Usage & Purchase Summary Section
    const csvIngredientUsage = computeIngredientUsageInRange(range.start, range.end);
    if (csvIngredientUsage.list.length > 0) {
      const openDays = Math.max(1, activeDays.length);
      csv += `\n=== 各食材區間用量與採購統計 ===\n`;
      csv += `排行, 食材/耗材品項, 區間總用量, 日均用量, 進貨次數, 平均單價(NT$), 區間總金額(NT$), 佔進貨成本比重(%), 主要供應商\n`;
      csvIngredientUsage.list.forEach((item, idx) => {
        const dailyAvg = item.primaryUnit && item.primaryQty > 0 ? `${(item.primaryQty / openDays).toFixed(2)} ${item.primaryUnit}/天` : '-';
        const unitPrice = item.avgUnitPrice !== null ? `NT$ ${item.avgUnitPrice}/${item.primaryUnit}` : '多單位';
        csv += `${idx + 1},${item.name.replace(/,/g, ' ')},${item.qtyDisplay.replace(/,/g, ' ')},${dailyAvg},${item.purchaseCount} 次,${unitPrice},${item.totalCost},${item.costShare.toFixed(1)}%,${item.vendorsText.replace(/,/g, ' ')}\n`;
      });
      csv += `合計,共 ${csvIngredientUsage.list.length} 項,-,-,共 ${csvIngredientUsage.totalRecords} 筆,-,${csvIngredientUsage.totalCost},100.0%,\n`;
    }

    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `龍城麵線_按月財務營業額報表_${range.start}_${range.end}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // Exporter for Monthly HTML interactive report
  const handleExportMonthlyCSV = () => {
    const range = getReportDateRange();
    const targetReports = monthlyReports.filter(r => r.month >= range.start && r.month <= range.end);

    if (targetReports.length === 0) {
      alert("目前尚無損益對帳資料可供匯出！");
      return;
    }

    // Calculations
    let totalRevenue = 0;
    let totalVariable = 0;
    let totalFixed = 0;
    let totalSystemRevenue = 0;
    let totalManualRevenue = 0;
    let totalExpensesPrint = 0;
    const reportsWithProfit = targetReports.map(r => {
      const dayGross = r.revenue - r.variableCosts;
      const dayGrossMargin = r.revenue > 0 ? ((dayGross / r.revenue) * 100) : 0;
      const dayNetProfit = dayGross - r.fixedCosts - (r.expenses || 0);
      const dayNetMargin = r.revenue > 0 ? ((dayNetProfit / r.revenue) * 100) : 0;
      return { 
        ...r, 
        grossProfit: dayGross,
        grossMargin: dayGrossMargin,
        profit: dayNetProfit,
        netMargin: dayNetMargin
      };
    });

    targetReports.forEach(r => {
      totalRevenue += (Number(r.revenue) || 0);
      totalSystemRevenue += (Number(r.systemRevenue) || 0);
      totalManualRevenue += (Number(r.manualRev) || 0);
      totalVariable += (Number(r.variableCosts) || 0);
      totalExpensesPrint += (Number(r.expenses) || 0);
    });

    const uniqueMonths = Array.from(new Set(targetReports.map(r => r.month.slice(0, 7))));
    uniqueMonths.forEach(m => {
      const activeFixed = fixedCosts.filter(fc => isFixedCostActiveInMonth(fc, m));
      totalFixed += activeFixed.reduce((sum, fc) => sum + fc.cost, 0);
    });

    const totalGrossProfit = totalRevenue - totalVariable;
    const grossMarginPercent = totalRevenue > 0 ? ((totalGrossProfit / totalRevenue) * 100) : 0;
    const netProfit = totalGrossProfit - totalFixed - totalExpensesPrint;
    const netMarginPercent = totalRevenue > 0 ? ((netProfit / totalRevenue) * 100) : 0;

    // Hourly order peak calculations
    const activeDays = targetReports.filter(r => (Number(r.revenue) || 0) > 0 || (Number(r.orderCount) || 0) > 0).map(r => r.month);
    const filteredOrders = orders.filter(o => {
      if (o.status !== 'completed' && o.status !== 'received') return false;
      const orderDate = new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
      return activeDays.includes(orderDate);
    });

    const hourlyCounts = Array(24).fill(0);
    filteredOrders.forEach(o => {
      try {
        const dateObj = new Date(o.timestamp);
        const hr = parseInt(new Intl.DateTimeFormat('zh-TW', { hour: 'numeric', hour12: false, timeZone: 'Asia/Taipei' }).format(dateObj)) || 0;
        if (hr >= 0 && hr < 24) {
          hourlyCounts[hr] += 1;
        }
      } catch (e) {
        const hr = new Date(o.timestamp).getHours();
        hourlyCounts[hr] += 1;
      }
    });

    const dayCount = activeDays.length || 1;
    const hourlyAvgs = hourlyCounts.map(count => count / dayCount);

    // Item & Mee-Sua Sales Analysis calculation (分拆麵線大小碗，並將單點肉包、套餐升級大肉包、量販包統一合併為「肉包」以顆數統計)
    const itemSalesMap = {};
    let totalItemsQty = 0;
    let totalItemsRevenue = 0;
    let totalItemsCost = 0;

    filteredOrders.forEach(o => {
      const orderItems = Array.isArray(o.items) ? o.items : [];
      orderItems.forEach(item => {
        const name = getItemDisplayNameWithSize(item);
        const qty = Number(item.quantity) || 1;
        const price = Number(item.price) || (item.totalPrice ? Number(item.totalPrice) / qty : 0);
        const itemTotal = Number(item.totalPrice) || (price * qty);
        const itemCost = calculateItemCost(item);

        const specs = Array.isArray(item.specs) ? item.specs : (typeof item.specs === 'string' ? [item.specs] : []);
        const upgradeStr = JSON.stringify(item.upgradeCombo || '') + ' ' + specs.join(' ');
        const rawName = String(item.name || '').trim();

        // 1. 若為單點肉包或量販包（不含麵線主餐），一律歸戶為「肉包」並換算為實際顆數
        const isStandaloneBun = (rawName.includes('肉包') || rawName.includes('包子')) && !rawName.includes('麵線') && !rawName.includes('+');
        if (isStandaloneBun) {
          const isBulkPack = rawName.includes('量販') || rawName.includes('10顆') || rawName.includes('10入');
          const bunPieces = isBulkPack ? (qty * 10) : ((rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('兩顆')) ? qty * 2 : qty);
          const bunLabel = '肉包';
          if (!itemSalesMap[bunLabel]) {
            itemSalesMap[bunLabel] = {
              name: bunLabel,
              qty: 0,
              revenue: 0,
              cost: 0,
              isMeeSua: false
            };
          }
          itemSalesMap[bunLabel].qty += bunPieces;
          itemSalesMap[bunLabel].revenue += itemTotal;
          itemSalesMap[bunLabel].cost += (15 * bunPieces);
          totalItemsQty += bunPieces;
          totalItemsRevenue += itemTotal;
          totalItemsCost += (15 * bunPieces);
          return;
        }

        // 2. 拆解套餐內含之肉包（門市套餐升級或外送含肉包組合），統一併入「肉包」
        let comboBunQty = 0;
        let comboBunPrice = 0;
        let comboBunCost = 0;
        const comboBunLabel = '肉包';

        if (!rawName.includes('肉包') && !rawName.includes('包子')) {
          if (upgradeStr.includes('肉包') || upgradeStr.includes('包子')) {
            const bunMultiplier = (upgradeStr.includes('2顆') || upgradeStr.includes('(2顆)') || upgradeStr.includes('2入') || upgradeStr.includes('兩顆') || upgradeStr.includes('大肉包 2顆') || upgradeStr.includes('大肉包(2顆)')) ? 2 : 1;
            comboBunQty = qty * bunMultiplier;
            const upgradePrice = Number(item.upgradeCombo?.price) || (bunMultiplier === 2 ? 35 : 20);
            comboBunPrice = upgradePrice * qty;
            comboBunCost = 15 * comboBunQty;
          }
        } else if (rawName.includes('+') && (rawName.includes('肉包') || rawName.includes('包子'))) {
          const bunMultiplier = (rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('(2顆)')) ? 2 : 1;
          comboBunQty = qty * bunMultiplier;
          comboBunPrice = 25 * comboBunQty;
          comboBunCost = 15 * comboBunQty;
        }

        if (comboBunQty > 0) {
          if (!itemSalesMap[comboBunLabel]) {
            itemSalesMap[comboBunLabel] = {
              name: comboBunLabel,
              qty: 0,
              revenue: 0,
              cost: 0,
              isMeeSua: false
            };
          }
          itemSalesMap[comboBunLabel].qty += comboBunQty;
          itemSalesMap[comboBunLabel].revenue += comboBunPrice;
          itemSalesMap[comboBunLabel].cost += comboBunCost;

          const mainRev = Math.max(0, itemTotal - comboBunPrice);
          const mainCost = Math.max(0, itemCost - comboBunCost);
          if (!itemSalesMap[name]) {
            itemSalesMap[name] = {
              name,
              qty: 0,
              revenue: 0,
              cost: 0,
              isMeeSua: name.includes('麵線') || name.includes('羹')
            };
          }
          itemSalesMap[name].qty += qty;
          itemSalesMap[name].revenue += mainRev;
          itemSalesMap[name].cost += mainCost;
        } else {
          if (!itemSalesMap[name]) {
            itemSalesMap[name] = {
              name,
              qty: 0,
              revenue: 0,
              cost: 0,
              isMeeSua: name.includes('麵線') || name.includes('羹')
            };
          }
          itemSalesMap[name].qty += qty;
          itemSalesMap[name].revenue += itemTotal;
          itemSalesMap[name].cost += itemCost;
        }
        totalItemsQty += qty + comboBunQty;
        totalItemsRevenue += itemTotal;
        totalItemsCost += itemCost;
      });
    });

    const itemSalesList = Object.values(itemSalesMap).map(item => {
      const grossProfit = item.revenue - item.cost;
      const grossMargin = item.revenue > 0 ? (grossProfit / item.revenue * 100) : 0;
      return {
        ...item,
        grossProfit,
        grossMargin
      };
    }).sort((a, b) => b.qty - a.qty);

    // Delivery Platform Breakdown for HTML report
    const isUberOrder = (o) => (
      o.type === 'uber' || o.type === 'ubereats' || o.paymentMethod === 'ubereats' || String(o.serialNum || o.order_number || '').startsWith('U-')
    );
    const isPandaOrder = (o) => (
      o.type === 'foodpanda' || o.type === 'panda' || o.paymentMethod === 'foodpanda' || String(o.serialNum || o.order_number || '').startsWith('P-')
    );
    const isDeliveryOrder = (o) => isUberOrder(o) || isPandaOrder(o) || o.type === 'delivery';

    const totalOrdersCount = filteredOrders.length;
    const storeOrders = filteredOrders.filter(o => !isDeliveryOrder(o));
    const uberOrders = filteredOrders.filter(isUberOrder);
    const pandaOrders = filteredOrders.filter(isPandaOrder);

    const storeRev = storeOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0) + totalManualRevenue;
    const storeCount = storeOrders.length;
    const storeAOV = storeCount > 0 ? Math.round(storeRev / storeCount) : 0;

    const uberNet = uberOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    const uberCount = uberOrders.length;
    const uberGross = uberOrders.reduce((sum, o) => {
      const orig = Number(o.items?.originalTotal) || Number(o.original_total) || 0;
      return sum + (orig > 0 ? orig : Math.round((Number(o.total) || 0) / (1 - 0.31)));
    }, 0);
    const uberFee = Math.max(0, uberGross - uberNet);
    const uberAOV = uberCount > 0 ? Math.round(uberGross / uberCount) : 0;

    const pandaNet = pandaOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    const pandaCount = pandaOrders.length;
    const pandaGross = pandaOrders.reduce((sum, o) => {
      const orig = Number(o.items?.originalTotal) || Number(o.original_total) || 0;
      return sum + (orig > 0 ? orig : Math.round((Number(o.total) || 0) / (1 - 0.35)));
    }, 0);
    const pandaFee = Math.max(0, pandaGross - pandaNet);
    const pandaAOV = pandaCount > 0 ? Math.round(pandaGross / pandaCount) : 0;

    let storeMeeSuaBig = 0, storeMeeSuaSmall = 0;
    let uberMeeSuaBig = 0, uberMeeSuaSmall = 0;
    let pandaMeeSuaBig = 0, pandaMeeSuaSmall = 0;
    const deliveryItemSalesMap = {};

    filteredOrders.forEach(o => {
      const isU = isUberOrder(o);
      const isP = isPandaOrder(o);
      const isDeliv = isU || isP;
      const orderItems = Array.isArray(o.items) ? o.items : [];

      orderItems.forEach(item => {
        const name = getItemDisplayNameWithSize(item);
        const qty = Number(item.quantity) || 1;

        if (name.includes('麵線') || name.includes('羹')) {
          if (name.includes('(大碗)')) {
            if (isU) uberMeeSuaBig += qty;
            else if (isP) pandaMeeSuaBig += qty;
            else storeMeeSuaBig += qty;
          } else if (name.includes('(小碗)')) {
            if (isU) uberMeeSuaSmall += qty;
            else if (isP) pandaMeeSuaSmall += qty;
            else storeMeeSuaSmall += qty;
          }
        }

        if (isDeliv) {
          const rawName = String(item.name || '').trim();
          const isStandaloneBun = (rawName.includes('肉包') || rawName.includes('包子')) && !rawName.includes('麵線') && !rawName.includes('+');
          if (isStandaloneBun) {
            const isBulkPack = rawName.includes('量販') || rawName.includes('10顆') || rawName.includes('10入');
            const bunPieces = isBulkPack ? (qty * 10) : ((rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('兩顆')) ? qty * 2 : qty);
            const bunLabel = '肉包';
            if (!deliveryItemSalesMap[bunLabel]) {
              deliveryItemSalesMap[bunLabel] = { name: bunLabel, qty: 0, uberQty: 0, pandaQty: 0, revenue: 0 };
            }
            deliveryItemSalesMap[bunLabel].qty += bunPieces;
            if (isU) deliveryItemSalesMap[bunLabel].uberQty += bunPieces;
            if (isP) deliveryItemSalesMap[bunLabel].pandaQty += bunPieces;
            deliveryItemSalesMap[bunLabel].revenue += (Number(item.totalPrice) || 0);
          } else {
            if (!deliveryItemSalesMap[name]) {
              deliveryItemSalesMap[name] = { name, qty: 0, uberQty: 0, pandaQty: 0, revenue: 0 };
            }
            deliveryItemSalesMap[name].qty += qty;
            if (isU) deliveryItemSalesMap[name].uberQty += qty;
            if (isP) deliveryItemSalesMap[name].pandaQty += qty;
            deliveryItemSalesMap[name].revenue += (Number(item.totalPrice) || 0);

            if (rawName.includes('+') && (rawName.includes('肉包') || rawName.includes('包子'))) {
              const bunMultiplier = (rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('(2顆)')) ? 2 : 1;
              const bunPieces = qty * bunMultiplier;
              const bunLabel = '肉包';
              if (!deliveryItemSalesMap[bunLabel]) {
                deliveryItemSalesMap[bunLabel] = { name: bunLabel, qty: 0, uberQty: 0, pandaQty: 0, revenue: 0 };
              }
              deliveryItemSalesMap[bunLabel].qty += bunPieces;
              if (isU) deliveryItemSalesMap[bunLabel].uberQty += bunPieces;
              if (isP) deliveryItemSalesMap[bunLabel].pandaQty += bunPieces;
            }
          }
        }
      });
    });

    const deliveryTopItems = Object.values(deliveryItemSalesMap).sort((a, b) => b.qty - a.qty);

    const meeSuaSalesList = itemSalesList.filter(item => item.isMeeSua);
    const itemSalesLabelsJson = JSON.stringify(itemSalesList.map(i => i.name));
    const itemSalesQtyJson = JSON.stringify(itemSalesList.map(i => i.qty));
    const itemSalesRevenueJson = JSON.stringify(itemSalesList.map(i => i.revenue));
    const itemSalesProfitJson = JSON.stringify(itemSalesList.map(i => i.grossProfit));

    // Dynamic JSON serialization for embedding in HTML
    const dailyDataJson = JSON.stringify([...reportsWithProfit].reverse().map(r => ({
      date: r.month,
      revenue: r.revenue,
      cost: r.fixedCosts + r.variableCosts,
      profit: r.profit
    })));

    const hourlyLabelsJson = JSON.stringify(Array(24).fill(0).map((_, hr) => 
      `${String(hr).padStart(2, '0')}:00-${String((hr + 1) % 24).padStart(2, '0')}:00`
    ));
    const hourlyAvgsJson = JSON.stringify(hourlyAvgs.map(v => parseFloat(v.toFixed(2))));

    // Standalone Interactive HTML Dashboard template
    const htmlContent = `<!DOCTYPE html>
<html lang="zh-TW">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${storeName || '龍城麵線'} - 財務損益對帳與客群時段分析報告 (${selectedMonthlyReportMonth})</title>
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;600;800&family=Noto+Sans+TC:wght@300;400;700;900&display=swap" rel="stylesheet">
  <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
  <style>
    :root {
      --primary: #ea580c;
      --primary-hover: #c2410c;
      --bg: #0f172a;
      --card-bg: #1e293b;
      --text: #f8fafc;
      --text-muted: #94a3b8;
      --border: #334155;
      --success: #10b981;
      --danger: #ef4444;
      --card-gradient: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);
    }
    body {
      font-family: 'Outfit', 'Noto Sans TC', sans-serif;
      background-color: var(--bg);
      color: var(--text);
      margin: 0;
      padding: 40px 20px;
      line-height: 1.5;
    }
    .container {
      max-width: 1200px;
      margin: 0 auto;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 2px solid var(--border);
      padding-bottom: 20px;
      margin-bottom: 30px;
    }
    .header-left {
      display: flex;
      align-items: center;
      gap: 15px;
    }
    .logo {
      font-size: 2.2rem;
      background: var(--primary);
      padding: 10px;
      border-radius: 12px;
      display: inline-block;
    }
    h1 {
      margin: 0;
      font-size: 1.8rem;
      font-weight: 900;
      color: #fff;
    }
    .report-badge {
      display: inline-block;
      background-color: rgba(234, 88, 12, 0.15);
      color: var(--primary);
      padding: 4px 12px;
      border-radius: 20px;
      font-size: 0.8rem;
      font-weight: bold;
      border: 1px solid rgba(234, 88, 12, 0.3);
      margin-top: 5px;
    }
    .btn-print {
      background-color: var(--primary);
      color: white;
      border: none;
      padding: 12px 24px;
      border-radius: 10px;
      font-weight: bold;
      cursor: pointer;
      font-size: 0.95rem;
      transition: all 0.2s;
      box-shadow: 0 4px 6px rgba(234, 88, 12, 0.2);
    }
    .btn-print:hover {
      background-color: var(--primary-hover);
      transform: translateY(-2px);
      box-shadow: 0 6px 12px rgba(234, 88, 12, 0.3);
    }
    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 20px;
      margin-bottom: 45px;
    }
    .kpi-card {
      background: var(--card-gradient);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px;
      box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.3);
      transition: transform 0.2s;
    }
    .kpi-card:hover {
      transform: translateY(-4px);
    }
    .kpi-title {
      font-size: 0.85rem;
      color: var(--text-muted);
      font-weight: bold;
      letter-spacing: 0.05em;
    }
    .kpi-value {
      font-size: 2rem;
      font-weight: 900;
      margin-top: 10px;
    }
    .kpi-value.profit { color: var(--success); }
    .kpi-value.loss { color: var(--danger); }
    .charts-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 30px;
      margin-bottom: 45px;
    }
    @media (min-width: 992px) {
      .charts-grid { grid-template-columns: 1fr 1fr; }
    }
    .chart-card {
      background: var(--card-gradient);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 28px;
      box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.3);
    }
    .chart-title {
      font-size: 1.15rem;
      font-weight: bold;
      margin-bottom: 24px;
      color: var(--primary);
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .table-card {
      background: var(--card-gradient);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 28px;
      box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.3);
      margin-bottom: 40px;
    }
    .table-container {
      overflow-x: auto;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.9rem;
      text-align: left;
    }
    th {
      border-bottom: 2px solid var(--border);
      padding: 14px;
      color: var(--primary);
      font-weight: 700;
      font-size: 0.95rem;
    }
    td {
      padding: 14px;
      border-bottom: 1px solid var(--border);
    }
    tr:last-child td {
      border-bottom: none;
    }
    .text-success { color: var(--success); font-weight: bold; }
    .text-danger { color: var(--danger); font-weight: bold; }
    
    @media print {
      body {
        background-color: white;
        color: black;
        padding: 0;
      }
      .btn-print { display: none; }
      .kpi-card, .chart-card, .table-card {
        box-shadow: none;
        border: 1px solid #ccc;
        background: white;
        color: black;
      }
      h1, .report-badge, .chart-title, th {
        color: black !important;
        -webkit-text-fill-color: black;
      }
      .kpi-value.profit { color: #15803d !important; }
      .kpi-value.loss { color: #b91c1c !important; }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div class="header-left">
        <div class="logo">🥢</div>
        <div>
          <h1>${storeName || '龍城麵線'} - 財務損益對帳與客群時段分析報告</h1>
          <div class="report-badge">📅 統計時段: <strong>${range.label} (${range.start === '2000-01-01' ? '全部歷史' : range.start} ~ ${range.end === '2099-12-31' ? '至今' : range.end})</strong></div>
        </div>
      </div>
      <button class="btn-print" onclick="window.print()">🖨️ 列印報告 / 存為 PDF</button>
    </header>

    <div class="kpis">
      <div class="kpi-card" style="border: 2px solid #ea580c; background: linear-gradient(135deg, rgba(234, 88, 12, 0.15) 0%, #1e293b 100%);">
        <div class="kpi-title">💰 營業總額 (營業額)</div>
        <div class="kpi-value" style="color: #fb923c;">NT$ ${totalRevenue.toLocaleString()}</div>
        <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 8px; line-height: 1.5;">
          <span>📱 系統點餐: NT$ ${totalSystemRevenue.toLocaleString()}</span><br/>
          <span>✍️ 手動補登: NT$ ${totalManualRevenue.toLocaleString()}</span>
        </div>
      </div>
      <div class="kpi-card">
        <div class="kpi-title">🧾 訂單數與客單價</div>
        <div class="kpi-value" style="color: #38bdf8;">${filteredOrders.length.toLocaleString()} <span style="font-size: 1rem; font-weight: normal;">筆</span></div>
        <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 8px; line-height: 1.5;">
          <span>🏷️ 平均客單價: NT$ ${filteredOrders.length > 0 ? Math.round(totalRevenue / filteredOrders.length) : 0}</span><br/>
          <span>📅 日均營業額: NT$ ${activeDays.length > 0 ? Math.round(totalRevenue / activeDays.length).toLocaleString() : 0}</span>
        </div>
      </div>
      <div class="kpi-card">
        <div class="kpi-title">💸 進貨變動成本</div>
        <div class="kpi-value" style="color: #ef4444;">-NT$ ${totalVariable.toLocaleString()}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-title">🥗 營業總毛利</div>
        <div class="kpi-value ${totalGrossProfit >= 0 ? 'profit' : 'loss'}">NT$ ${totalGrossProfit.toLocaleString()}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-title">📊 營業毛利率</div>
        <div class="kpi-value ${grossMarginPercent >= 0 ? 'profit' : 'loss'}">${grossMarginPercent.toFixed(1)}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-title">💡 營運費用支出</div>
        <div class="kpi-value" style="color: #6366f1;">-NT$ ${totalExpensesPrint.toLocaleString()}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-title">🏢 固定成本總額</div>
        <div class="kpi-value" style="color: #ef4444;">-NT$ ${totalFixed.toLocaleString()}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-title">📈 營運淨利與淨利率</div>
        <div class="kpi-value ${netProfit >= 0 ? 'profit' : 'loss'}">
          NT$ ${netProfit.toLocaleString()}
          <span style="font-size: 0.85rem; font-weight: normal; opacity: 0.85;">(${netMarginPercent.toFixed(1)}%)</span>
        </div>
      </div>
    </div>

    <div class="charts-grid">
      <div class="chart-card">
        <div class="chart-title">📈 每日收支淨利趨勢曲線</div>
        <div style="height: 320px; position: relative;">
          <canvas id="profitTrendChart"></canvas>
        </div>
      </div>
      <div class="chart-card">
        <div class="chart-title">⏰ 平均點單時段分佈 (每小時)</div>
        <div style="height: 320px; position: relative;">
          <canvas id="hourlyOrderChart"></canvas>
        </div>
      </div>
    </div>

    <!-- Mee-Sua & Item Sales Analysis Charts -->
    <div class="charts-grid">
      <div class="chart-card">
        <div class="chart-title">🍜 各麵線與品項銷售數量佔比</div>
        <div style="height: 320px; position: relative;">
          <canvas id="itemQtyDoughnutChart"></canvas>
        </div>
      </div>
      <div class="chart-card">
        <div class="chart-title">💵 各麵線與品項銷售金額佔比</div>
        <div style="height: 320px; position: relative;">
          <canvas id="itemRevenueBarChart"></canvas>
        </div>
      </div>
    </div>

    <!-- 🍲 大單位物料換算與產能效益分析 (HTML 展報) -->
    <div class="table-card">
      <div class="chart-title">🍲 大單位物料換算與產能效益分析 (一鍋/桶能賣幾碗？)</div>
      <p style="font-size: 0.8rem; color: #94a3b8; margin: 4px 0 16px 0;">
        比對統計區間內大單位製作量（如大鍋麵線）與實際售出之大碗/小碗數量、每鍋產出效益與毛利貢獻。
      </p>
      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>物料項目</th>
              <th>本期製作量</th>
              <th>大碗售出</th>
              <th>小碗售出</th>
              <th>實售總碗數</th>
              <th style="color: #10b981;">每鍋平均總碗數</th>
              <th>等效產能達成率</th>
              <th>每鍋營收貢獻</th>
              <th style="color: #10b981;">每鍋預估毛利</th>
            </tr>
          </thead>
          <tbody>
            ${(() => {
              const activeReportMonths = Array.from(new Set(targetReports.map(r => r.month.slice(0, 7))));
              return (batchYieldTemplates || []).map(tmpl => {
                let bigBowl = 0;
                let smallBowl = 0;
                let tmplRev = 0;

                filteredOrders.forEach(o => {
                  const itemsArr = Array.isArray(o.items) ? o.items : (o.items?.cart || []);
                  itemsArr.forEach(it => {
                    const isMatch = (it.category === tmpl.category) || 
                                    (tmpl.category === 'mee-sua' && (it.name?.includes('麵線') || it.name?.includes('清麵線') || it.name?.includes('綜合')));
                    if (isMatch) {
                      const qty = Number(it.quantity) || 1;
                      const price = Number(it.totalPrice) || (Number(it.price) * qty) || 0;
                      tmplRev += price;
                      const specStr = String(it.specs || it.spec || '');
                      if (specStr.includes(tmpl.portionSpecs[1]?.label || '大碗') || specStr.includes('大')) {
                        bigBowl += qty;
                      } else {
                        smallBowl += qty;
                      }
                    }
                  });
                });

                let totalBatches = 0;
                let totalCost = 0;
                activeReportMonths.forEach(m => {
                  totalBatches += getBatchPotsForMonth(m, tmpl.id);
                  totalCost += getBatchCostForMonth(m, tmpl.id, tmpl.batchCost || 0);
                });

                const totalSold = bigBowl + smallBowl;
                const avgBowls = totalBatches > 0 ? (totalSold / totalBatches).toFixed(1) : '-';
                const avgBig = totalBatches > 0 ? (bigBowl / totalBatches).toFixed(1) : '-';
                const avgSmall = totalBatches > 0 ? (smallBowl / totalBatches).toFixed(1) : '-';
                const bigW = Number(tmpl.portionSpecs[1]?.weight) || 1.35;
                const equivPortions = (smallBowl * 1.0) + (bigBowl * bigW);
                const avgEquiv = totalBatches > 0 ? (equivPortions / totalBatches).toFixed(1) : '-';
                const expPortions = Number(tmpl.expectedPortions) || 40;
                const yieldEff = (totalBatches > 0 && expPortions > 0) ? ((avgEquiv / expPortions) * 100).toFixed(1) + '%' : '-';
                const avgRev = totalBatches > 0 ? Math.round(tmplRev / totalBatches) : 0;
                const avgCost = totalBatches > 0 ? Math.round(totalCost / totalBatches) : tmpl.batchCost;
                const avgGross = avgRev - avgCost;

                return `
                  <tr>
                    <td style="font-weight: bold; color: #ea580c;">${tmpl.name}</td>
                    <td style="font-weight: bold; color: #8b5cf6;">${totalBatches > 0 ? totalBatches + ' ' + tmpl.batchUnit : '尚未登錄'}</td>
                    <td style="color: #38bdf8; font-weight: bold;">${bigBowl} 碗</td>
                    <td style="color: #ea580c; font-weight: bold;">${smallBowl} 碗</td>
                    <td style="font-weight: bold;">${totalSold} 碗</td>
                    <td style="font-weight: bold; color: #10b981; font-size: 1.05rem;">
                      ${totalBatches > 0 ? avgBowls + ' 碗/' + tmpl.batchUnit + ' <span style="font-size:0.75rem;color:#94a3b8;">(大 ' + avgBig + ' + 小 ' + avgSmall + ')</span>' : '-'}
                    </td>
                    <td style="font-weight: bold;">${yieldEff}</td>
                    <td style="font-weight: bold;">${totalBatches > 0 ? 'NT$ ' + avgRev.toLocaleString() : '-'}</td>
                    <td style="font-weight: bold; color: #10b981;">${totalBatches > 0 ? 'NT$ ' + avgGross.toLocaleString() : '-'}</td>
                  </tr>
                `;
              }).join('');
            })()}
          </tbody>
        </table>
      </div>
    </div>

    <!-- 🛵 門市現場 vs 外送雙平台 (Uber Eats & foodpanda) 效益與抽成深入分析報告 -->
    <div class="table-card">
      <div class="chart-title">🛵 門市現場 vs 外送雙平台 (Uber Eats & foodpanda) 效益與抽成深度分析</div>
      <p style="font-size: 0.8rem; color: #94a3b8; margin: 4px 0 16px 0;">
        比對各銷售管道之訂單筆數、平台原價總額、手續費抽成、店家實收營業額、平均客單價及麵線大/小碗銷售偏好。
      </p>
      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>銷售管道</th>
              <th>訂單筆數 (佔比)</th>
              <th>平台原始總額</th>
              <th>平台佣金抽成</th>
              <th style="color: #10b981;">店家實收營業額</th>
              <th>平均客單價</th>
              <th>麵線 (大碗) 銷量</th>
              <th>麵線 (小碗) 銷量</th>
              <th>大碗偏好率</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td style="font-weight: bold; color: #ea580c;">🏪 門市現場 (內用+外帶)</td>
              <td style="font-weight: bold;">${storeCount} 筆 (${totalOrdersCount > 0 ? ((storeCount / totalOrdersCount) * 100).toFixed(1) : 0}%)</td>
              <td>NT$ ${storeRev.toLocaleString()}</td>
              <td style="color: #94a3b8;">NT$ 0 (免抽成)</td>
              <td style="font-weight: bold; color: #10b981;">NT$ ${storeRev.toLocaleString()}</td>
              <td style="font-weight: bold;">NT$ ${storeAOV}</td>
              <td style="color: #38bdf8; font-weight: bold;">${storeMeeSuaBig} 碗</td>
              <td style="color: #fb923c; font-weight: bold;">${storeMeeSuaSmall} 碗</td>
              <td style="font-weight: bold;">${(storeMeeSuaBig + storeMeeSuaSmall) > 0 ? ((storeMeeSuaBig / (storeMeeSuaBig + storeMeeSuaSmall)) * 100).toFixed(1) : 0}%</td>
            </tr>
            <tr>
              <td style="font-weight: bold; color: #059669;">🛵 Uber Eats 外送</td>
              <td style="font-weight: bold;">${uberCount} 筆 (${totalOrdersCount > 0 ? ((uberCount / totalOrdersCount) * 100).toFixed(1) : 0}%)</td>
              <td>NT$ ${uberGross.toLocaleString()}</td>
              <td style="color: #ef4444; font-weight: bold;">-NT$ ${uberFee.toLocaleString()} (約 31%)</td>
              <td style="font-weight: bold; color: #10b981;">NT$ ${uberNet.toLocaleString()}</td>
              <td style="font-weight: bold;">NT$ ${uberAOV}</td>
              <td style="color: #38bdf8; font-weight: bold;">${uberMeeSuaBig} 碗</td>
              <td style="color: #fb923c; font-weight: bold;">${uberMeeSuaSmall} 碗</td>
              <td style="font-weight: bold;">${(uberMeeSuaBig + uberMeeSuaSmall) > 0 ? ((uberMeeSuaBig / (uberMeeSuaBig + uberMeeSuaSmall)) * 100).toFixed(1) : 0}%</td>
            </tr>
            <tr>
              <td style="font-weight: bold; color: #D70F64;">🐼 foodpanda 熊貓外送</td>
              <td style="font-weight: bold;">${pandaCount} 筆 (${totalOrdersCount > 0 ? ((pandaCount / totalOrdersCount) * 100).toFixed(1) : 0}%)</td>
              <td>NT$ ${pandaGross.toLocaleString()}</td>
              <td style="color: #ef4444; font-weight: bold;">-NT$ ${pandaFee.toLocaleString()} (約 35%)</td>
              <td style="font-weight: bold; color: #10b981;">NT$ ${pandaNet.toLocaleString()}</td>
              <td style="font-weight: bold;">NT$ ${pandaAOV}</td>
              <td style="color: #38bdf8; font-weight: bold;">${pandaMeeSuaBig} 碗</td>
              <td style="color: #fb923c; font-weight: bold;">${pandaMeeSuaSmall} 碗</td>
              <td style="font-weight: bold;">${(pandaMeeSuaBig + pandaMeeSuaSmall) > 0 ? ((pandaMeeSuaBig / (pandaMeeSuaBig + pandaMeeSuaSmall)) * 100).toFixed(1) : 0}%</td>
            </tr>
            <tr style="background: rgba(255, 255, 255, 0.04); font-weight: bold; border-top: 2px solid var(--border);">
              <td style="color: #38bdf8;">🛵 外送雙平台小計</td>
              <td>${uberCount + pandaCount} 筆 (${totalOrdersCount > 0 ? (((uberCount + pandaCount) / totalOrdersCount) * 100).toFixed(1) : 0}%)</td>
              <td>NT$ ${(uberGross + pandaGross).toLocaleString()}</td>
              <td style="color: #ef4444;">-NT$ ${(uberFee + pandaFee).toLocaleString()}</td>
              <td style="color: #10b981;">NT$ ${(uberNet + pandaNet).toLocaleString()}</td>
              <td>NT$ ${(uberCount + pandaCount) > 0 ? Math.round((uberGross + pandaGross) / (uberCount + pandaCount)) : 0}</td>
              <td style="color: #38bdf8;">${uberMeeSuaBig + pandaMeeSuaBig} 碗</td>
              <td style="color: #fb923c;">${uberMeeSuaSmall + pandaMeeSuaSmall} 碗</td>
              <td>${(uberMeeSuaBig + pandaMeeSuaBig + uberMeeSuaSmall + pandaMeeSuaSmall) > 0 ? (((uberMeeSuaBig + pandaMeeSuaBig) / (uberMeeSuaBig + pandaMeeSuaBig + uberMeeSuaSmall + pandaMeeSuaSmall)) * 100).toFixed(1) : 0}%</td>
            </tr>
          </tbody>
        </table>
      </div>

      ${deliveryTopItems.length > 0 ? `
        <div style="margin-top: 22px; border-top: 1px dashed var(--border); padding-top: 16px;">
          <div style="font-size: 0.95rem; font-weight: bold; color: #38bdf8; margin-bottom: 12px; display: flex; align-items: center; gap: 6px;">
            <span>🔥 外送雙平台最熱銷品項 TOP 5 (含大小碗分拆)</span>
          </div>
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px;">
            ${deliveryTopItems.slice(0, 5).map((it, idx) => `
              <div style="background: rgba(0,0,0,0.3); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px;">
                <div style="font-size: 0.75rem; color: #94a3b8; font-weight: bold;">第 ${idx + 1} 名</div>
                <div style="font-size: 1rem; font-weight: 900; color: #fff; margin: 4px 0;">${it.name}</div>
                <div style="font-size: 0.8rem; color: #38bdf8;">總銷量: <strong>${it.qty} 份</strong></div>
                <div style="font-size: 0.75rem; color: #94a3b8; margin-top: 2px;">
                  <span>Uber: ${it.uberQty}</span> ｜ <span>熊貓: ${it.pandaQty}</span>
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      ` : ''}
    </div>

    <!-- Mee-Sua & Item Sales Analysis Table -->
    <div class="table-card">
      <div class="chart-title">🍜 各類麵線與餐點品項銷售與毛利深度分析表</div>
      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>排行</th>
              <th>餐點/麵線品項名稱</th>
              <th>累積銷售量 (佔比)</th>
              <th>銷售總額 (佔比)</th>
              <th>食材總成本 (NT$)</th>
              <th>毛利額 (NT$)</th>
              <th>毛利率 (%)</th>
              <th>平均售價</th>
            </tr>
          </thead>
          <tbody>
            ${itemSalesList.length === 0 ? '<tr><td colspan="8" style="text-align: center; color: #94a3b8;">此期間無銷售明細數據</td></tr>' : 
              itemSalesList.map((item, idx) => {
                const avgPrice = item.qty > 0 ? Math.round(item.revenue / item.qty) : 0;
                const isProfitable = item.grossProfit >= 0;
                return `
                <tr>
                  <td style="font-weight: bold; color: ${idx < 3 ? '#ea580c' : 'inherit'};">${idx === 0 ? '🥇 1' : idx === 1 ? '🥈 2' : idx === 2 ? '🥉 3' : String(idx + 1)}</td>
                  <td style="font-weight: bold;">
                    ${item.name}
                    ${item.isMeeSua ? '<span style="margin-left: 6px; padding: 2px 6px; font-size: 0.65rem; border-radius: 4px; background-color: rgba(234,88,12,0.15); color: #ea580c; font-weight: bold;">麵線類</span>' : ''}
                  </td>
                  <td style="font-weight: bold; color: #38bdf8;">${item.qty.toLocaleString()} 份</td>
                  <td style="font-weight: bold;">NT$ ${item.revenue.toLocaleString()}</td>
                  <td style="color: #ef4444;">NT$ ${item.cost.toLocaleString()}</td>
                  <td style="font-weight: bold; color: ${isProfitable ? '#10b981' : '#ef4444'};">NT$ ${item.grossProfit.toLocaleString()}</td>
                  <td style="font-weight: bold; color: ${isProfitable ? '#10b981' : '#ef4444'};">${item.grossMargin.toFixed(1)}%</td>
                  <td>NT$ ${avgPrice}</td>
                </tr>`;
              }).join('')
            }
          </tbody>
        </table>
      </div>
    </div>

    <div class="table-card">
      <div class="chart-title">🥬 各食材區間用量與採購統計</div>
      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>食材 / 耗材品項</th>
              <th>區間總用量</th>
              <th>日均用量</th>
              <th>進貨次數</th>
              <th>平均單價</th>
              <th>區間總金額</th>
              <th>佔進貨成本比重</th>
              <th>主要供應商</th>
            </tr>
          </thead>
          <tbody>
            ${(() => {
              const htmlIngUsage = computeIngredientUsageInRange(range.start, range.end);
              const openDaysHtml = Math.max(1, activeDays.length);
              if (htmlIngUsage.list.length === 0) {
                return '<tr><td colspan="8" style="text-align:center;color:var(--text-muted);padding:16px;">此區間尚無食材採購用量紀錄</td></tr>';
              }
              return htmlIngUsage.list.map(item => {
                const dailyAvg = item.primaryUnit && item.primaryQty > 0
                  ? `${(item.primaryQty / openDaysHtml).toFixed(2)} ${item.primaryUnit}/天`
                  : '—';
                const unitPrice = item.avgUnitPrice !== null ? `NT$ ${item.avgUnitPrice.toLocaleString()} / ${item.primaryUnit}` : '多單位';
                return `
                <tr>
                  <td style="font-weight:bold;">${item.name}</td>
                  <td style="font-weight:bold;color:var(--primary);">${item.qtyDisplay}</td>
                  <td style="color:var(--text-muted);">${dailyAvg}</td>
                  <td>${item.purchaseCount} 次</td>
                  <td style="color:var(--text-muted);">${unitPrice}</td>
                  <td style="font-weight:bold;color:#ea580c;">NT$ ${item.totalCost.toLocaleString()}</td>
                  <td style="font-weight:bold;">${item.costShare.toFixed(1)}%</td>
                  <td style="color:var(--text-muted);">${item.vendorsText}</td>
                </tr>`;
              }).join('') + `
                <tr style="font-weight:bold;background:rgba(255,255,255,0.03);">
                  <td>合計 (${htmlIngUsage.list.length} 項)</td>
                  <td colspan="4" style="color:var(--text-muted);">共 ${htmlIngUsage.totalRecords} 筆進貨紀錄</td>
                  <td style="color:#ea580c;">NT$ ${htmlIngUsage.totalCost.toLocaleString()}</td>
                  <td colspan="2">100.0%</td>
                </tr>`;
            })()}
          </tbody>
        </table>
      </div>
    </div>

    <div class="table-card">
      <div class="chart-title">📊 每日收支損益與毛利明細對帳表</div>
      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>對帳日期</th>
              <th>營業總額 (營業額)</th>
              <th>系統營業額</th>
              <th>手動補登</th>
              <th>訂單數</th>
              <th>進貨變動成本</th>
              <th>💡 營運費用</th>
              <th>營業毛利</th>
              <th>毛利率</th>
              <th>固定成本</th>
              <th>單日淨利</th>
              <th>狀態</th>
            </tr>
          </thead>
          <tbody>
            ${reportsWithProfit.map(r => {
              const isProfitable = r.profit >= 0;
              return `
              <tr>
                <td style="font-weight: bold; color: var(--primary);">${r.month}</td>
                <td style="font-weight: bold; color: #fb923c; font-size: 0.95rem;">NT$ ${r.revenue.toLocaleString()}</td>
                <td style="color: var(--text-muted);">NT$ ${(r.systemRevenue || 0).toLocaleString()}</td>
                <td style="color: var(--text-muted);">NT$ ${(r.manualRev || 0).toLocaleString()}</td>
                <td style="color: #38bdf8; font-weight: bold;">${r.orderCount || 0} 筆</td>
                <td style="color: #ea580c;">NT$ ${r.variableCosts.toLocaleString()}</td>
                <td style="color: #6366f1; font-weight: bold;">NT$ ${(r.expenses || 0).toLocaleString()}</td>
                <td style="font-weight: bold; color: ${r.grossProfit >= 0 ? '#10b981' : '#ef4444'};">NT$ ${r.grossProfit.toLocaleString()}</td>
                <td style="font-weight: bold;">${r.grossMargin.toFixed(1)}%</td>
                <td style="color: #ef4444;">NT$ ${r.fixedCosts.toLocaleString()}</td>
                <td class="${isProfitable ? 'text-success' : 'text-danger'}" style="font-weight: bold; font-size: 0.95rem;">NT$ ${r.profit.toLocaleString()}</td>
                <td>
                  <span style="background-color: ${isProfitable ? 'rgba(16,185,129,0.1)' : 'rgba(239,68,68,0.1)'}; color: ${isProfitable ? '#10b981' : '#ef4444'}; padding: 2px 8px; border-radius: 20px; font-size: 0.75rem; font-weight: bold;">
                    ${isProfitable ? '盈餘' : '虧損'}
                  </span>
                </td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  </div>

  <script>
    // Embed data sets
    const dailyData = ${dailyDataJson};
    const hourlyLabels = ${hourlyLabelsJson};
    const hourlyAvgs = ${hourlyAvgsJson};

    // 1. Render Daily Profit Trend Line Chart
    const ctx1 = document.getElementById('profitTrendChart').getContext('2d');
    new Chart(ctx1, {
      type: 'line',
      data: {
        labels: dailyData.map(d => d.date),
        datasets: [
          {
            label: '單日淨利潤 (NT$)',
            data: dailyData.map(d => d.profit),
            borderColor: '#ea580c',
            backgroundColor: 'rgba(234, 88, 12, 0.1)',
            fill: true,
            tension: 0.4,
            borderWidth: 3,
            pointBackgroundColor: '#ea580c'
          },
          {
            label: '單日營業額 (NT$)',
            data: dailyData.map(d => d.revenue),
            borderColor: '#10b981',
            backgroundColor: 'rgba(16, 185, 129, 0.1)',
            fill: false,
            tension: 0.3,
            borderWidth: 3,
            pointBackgroundColor: '#10b981',
            hidden: false
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            labels: { color: '#94a3b8', font: { family: 'Noto Sans TC' } }
          }
        },
        scales: {
          x: {
            grid: { color: '#334155' },
            ticks: { color: '#94a3b8' }
          },
          y: {
            grid: { color: '#334155' },
            ticks: { color: '#94a3b8' }
          }
        }
      }
    });

    // 2. Render Hourly Order Distribution Bar Chart
    const ctx2 = document.getElementById('hourlyOrderChart').getContext('2d');
    new Chart(ctx2, {
      type: 'bar',
      data: {
        labels: hourlyLabels,
        datasets: [{
          label: '平均訂單筆數 (筆/日)',
          data: hourlyAvgs,
          backgroundColor: 'rgba(234, 88, 12, 0.75)',
          borderColor: '#ea580c',
          borderWidth: 1,
          borderRadius: 4
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            labels: { color: '#94a3b8' }
          }
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: { color: '#94a3b8', maxRotation: 45, minRotation: 45 }
          },
          y: {
            grid: { color: '#334155' },
            ticks: { color: '#94a3b8' }
          }
        }
      }
    });

    // 3. Render Item Qty Doughnut Chart
    const itemLabels = ${itemSalesLabelsJson};
    const itemQtys = ${itemSalesQtyJson};
    const itemRevenues = ${itemSalesRevenueJson};

    const palette = [
      '#ea580c', '#38bdf8', '#10b981', '#f59e0b', '#8b5cf6',
      '#ec4899', '#06b6d4', '#84cc16', '#6366f1', '#14b8a6', '#f43f5e'
    ];

    const ctx3 = document.getElementById('itemQtyDoughnutChart').getContext('2d');
    new Chart(ctx3, {
      type: 'doughnut',
      data: {
        labels: itemLabels,
        datasets: [{
          data: itemQtys,
          backgroundColor: palette.slice(0, itemLabels.length),
          borderColor: '#1e293b',
          borderWidth: 2
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'right',
            labels: { color: '#94a3b8', font: { family: 'Noto Sans TC', size: 11 } }
          },
          tooltip: {
            callbacks: {
              label: function(context) {
                var value = Number(context.raw) || 0;
                var total = context.dataset.data.reduce(function(acc, curr) { return acc + (Number(curr) || 0); }, 0);
                var percent = total > 0 ? ((value / total) * 100).toFixed(1) : '0.0';
                return ' ' + percent + '% (' + value.toLocaleString() + ' 份)';
              }
            }
          }
        }
      }
    });

    // 4. Render Item Revenue Doughnut Chart
    const ctx4 = document.getElementById('itemRevenueBarChart').getContext('2d');
    new Chart(ctx4, {
      type: 'doughnut',
      data: {
        labels: itemLabels,
        datasets: [{
          data: itemRevenues,
          backgroundColor: palette.slice(0, itemLabels.length),
          borderColor: '#1e293b',
          borderWidth: 2
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'right',
            labels: { color: '#94a3b8', font: { family: 'Noto Sans TC', size: 11 } }
          },
          tooltip: {
            callbacks: {
              label: function(context) {
                var value = Number(context.raw) || 0;
                var total = context.dataset.data.reduce(function(acc, curr) { return acc + (Number(curr) || 0); }, 0);
                var percent = total > 0 ? ((value / total) * 100).toFixed(1) : '0.0';
                return ' ' + percent + '% (NT$ ' + value.toLocaleString() + ')';
              }
            }
          }
        }
      }
    });
  </script>
</body>
</html>`;

    const blob = new Blob([htmlContent], { type: "text/html;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank');
  };

  // Helper: Parse raw DB rows into formatted clientOrders and merge SYSTEM_STORE_CLOSE dates
  const processAndFilterRawOrders = (rawRows) => {
    const storeOrders = filterOrdersByStore(rawRows, storeCode);
    const clientOrders = storeOrders.filter(o => {
      let itemsData = o.items;
      if (typeof itemsData === 'string') {
        try { itemsData = JSON.parse(itemsData); } catch (e) { itemsData = {}; }
      }
      if (itemsData?.customerName === 'SYSTEM_STORE_CLOSE') return false;
      const orderNumStr = String(o.order_number || '');
      const isTest = o.type === 'test' || itemsData?.is_test === true || orderNumStr.startsWith('TEST-') || orderNumStr.startsWith('TEST');
      return !isTest;
    });

    const cloudClosedDates = storeOrders
      .filter(o => {
        let itemsData = o.items;
        if (typeof itemsData === 'string') {
          try { itemsData = JSON.parse(itemsData); } catch (e) { itemsData = {}; }
        }
        return itemsData?.customerName === 'SYSTEM_STORE_CLOSE';
      })
      .map(o => new Date(o.created_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }));

    if (cloudClosedDates.length > 0) {
      const local = JSON.parse(localStorage.getItem(`${storeCode}_restaurant_closed_dates`) || localStorage.getItem('restaurant_closed_dates') || '[]');
      const merged = Array.from(new Set([...local, ...cloudClosedDates]));
      setClosedDates(merged);
      localStorage.setItem(`${storeCode}_restaurant_closed_dates`, JSON.stringify(merged));
    }

    return clientOrders.map(formatSupabaseOrder).filter(Boolean);
  };

  // Initial lightweight fetch on page open: explicit 35-day time range + limit 600 (covering today, this month & last 30 days)
  const fetchOrders = async () => {
    try {
      const initialLimit = 600;
      const initialStartDate = new Date(Date.now() - 35 * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
      const initialStartISO = new Date(`${initialStartDate}T00:00:00+08:00`).toISOString();
      const { data, error } = await supabase
        .from('orders')
        .select('*')
        .gte('created_at', initialStartISO)
        .order('id', { ascending: false })
        .limit(initialLimit);
      if (error) throw error;
      if (data && data.length > 0) {
        const lastRow = data[data.length - 1];
        oldestLoadedOrderIdRef.current = lastRow.id;
        const oldestDate = new Date(lastRow.created_at || lastRow.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
        const effectiveOldest = data.length < initialLimit ? (initialStartDate < oldestDate ? initialStartDate : oldestDate) : oldestDate;
        oldestLoadedOrderDateRef.current = effectiveOldest;
        setOldestLoadedOrderDate(effectiveOldest);
        setOrders(processAndFilterRawOrders(data));
      } else {
        oldestLoadedOrderDateRef.current = initialStartDate;
        setOldestLoadedOrderDate(initialStartDate);
        setOrders([]);
      }
    } catch (err) {
      console.error("Failed to load orders in BookkeepingView:", err);
      setOrders([]);
    }
  };

  // ⚡ 按需增量載入更早的歷史訂單 (帶入明確的 created_at >= targetDateStr 時間區間與 id < currentOldestId 條件)
  const ensureOrdersLoadedUntil = useCallback(async (targetDateStr = '2026-07-01') => {
    if (isAllHistoryLoaded || isFetchingMoreOrdersRef.current) return;
    if (oldestLoadedOrderDateRef.current && oldestLoadedOrderDateRef.current <= targetDateStr) return;

    isFetchingMoreOrdersRef.current = true;
    setIsLoadingMoreOrders(true);
    try {
      let currentOldestId = oldestLoadedOrderIdRef.current;
      let currentOldestDate = oldestLoadedOrderDateRef.current;
      const targetStartISO = new Date(`${targetDateStr}T00:00:00+08:00`).toISOString();
      let newlyFetchedRaw = [];
      const chunkSize = 800;
      const maxChunks = 12;

      for (let i = 0; i < maxChunks; i++) {
        let query = supabase
          .from('orders')
          .select('*')
          .gte('created_at', targetStartISO)
          .order('id', { ascending: false })
          .limit(chunkSize);
        if (currentOldestId) {
          query = query.lt('id', currentOldestId);
        }
        const { data: chunk, error } = await query;
        if (error) throw error;
        if (!chunk || chunk.length === 0) {
          oldestLoadedOrderDateRef.current = targetDateStr;
          setOldestLoadedOrderDate(targetDateStr);
          if (targetDateStr <= '2026-07-23') {
            setIsAllHistoryLoaded(true);
          }
          break;
        }
        newlyFetchedRaw = newlyFetchedRaw.concat(chunk);
        const lastRow = chunk[chunk.length - 1];
        currentOldestId = lastRow.id;
        currentOldestDate = new Date(lastRow.created_at || lastRow.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
        oldestLoadedOrderIdRef.current = currentOldestId;

        if (chunk.length < chunkSize) {
          const finalDate = targetDateStr < currentOldestDate ? targetDateStr : currentOldestDate;
          oldestLoadedOrderDateRef.current = finalDate;
          setOldestLoadedOrderDate(finalDate);
          if (targetDateStr <= '2026-07-23') {
            setIsAllHistoryLoaded(true);
          }
          break;
        } else {
          oldestLoadedOrderDateRef.current = currentOldestDate;
          setOldestLoadedOrderDate(currentOldestDate);
        }
        if (currentOldestDate <= targetDateStr) {
          break;
        }
      }

      if (newlyFetchedRaw.length > 0) {
        const formattedMore = processAndFilterRawOrders(newlyFetchedRaw);
        setOrders(prev => {
          const existingIds = new Set(prev.map(o => String(o.id)));
          const uniqueMore = formattedMore.filter(o => !existingIds.has(String(o.id)));
          return [...prev, ...uniqueMore];
        });
      }
    } catch (err) {
      console.error("Failed to lazy-load older orders:", err);
    } finally {
      isFetchingMoreOrdersRef.current = false;
      setIsLoadingMoreOrders(false);
    }
  }, [isAllHistoryLoaded, storeCode]);

  const mapRawPurchasesForStore = (rawRows) => {
    const currentCode = (storeCode || 'dragon').toLowerCase();
    const storePurchases = (rawRows || []).filter(p => {
      if (currentCode === 'dragon') {
        return !p.item_name?.startsWith('[') || p.item_name?.startsWith('[dragon] ');
      }
      if (currentCode === 'luzhou' || currentCode === 'luzhou7') {
        return p.item_name?.startsWith('[luzhou] ') || p.item_name?.startsWith('[luzhou7] ');
      }
      return p.item_name?.startsWith(`[${currentCode}] `);
    });

    return storePurchases.map(p => ({
      id: String(p.id),
      date: p.date,
      time: p.time,
      vendor: p.vendor,
      itemName: stripNameForStore(p.item_name, storeCode),
      quantity: p.quantity,
      cost: Number(p.cost),
      status: p.status,
      rating: p.rating,
      tags: p.evaluation_tags,
      qualityNote: p.quality_note
    }));
  };

  // ⚡ 按需增量載入更早的進貨紀錄 (帶入明確的 date >= targetDateStr 與 date < oldestLoadedPurchaseDate 時間區間)
  const ensurePurchasesLoadedUntil = useCallback(async (targetDateStr = '2026-07-01') => {
    if (isAllPurchasesLoaded || isFetchingMorePurchasesRef.current) return;
    if (oldestLoadedPurchaseDateRef.current && oldestLoadedPurchaseDateRef.current <= targetDateStr) return;
    if (!oldestLoadedPurchaseDateRef.current) return;

    isFetchingMorePurchasesRef.current = true;
    try {
      const prevOldestDate = oldestLoadedPurchaseDateRef.current;
      const { data: moreData, error } = await supabase
        .from('purchases')
        .select('*')
        .gte('date', targetDateStr)
        .lt('date', prevOldestDate)
        .order('id', { ascending: false })
        .limit(500);
      if (error) throw error;

      oldestLoadedPurchaseDateRef.current = targetDateStr;
      if (targetDateStr <= '2026-07-23') {
        setIsAllPurchasesLoaded(true);
      }

      if (moreData && moreData.length > 0) {
        const mappedMore = mapRawPurchasesForStore(moreData);
        setPurchases(prev => {
          const existingIds = new Set(prev.map(p => String(p.id)));
          const uniqueMore = mappedMore.filter(p => !existingIds.has(String(p.id)));
          return [...prev, ...uniqueMore];
        });
      }
    } catch (err) {
      console.warn("Failed to lazy-load older purchases:", err);
    } finally {
      isFetchingMorePurchasesRef.current = false;
    }
  }, [isAllPurchasesLoaded, storeCode]);

  // 監聽使用者選擇的日期或報表區間，若需要更早的歷史訂單或進貨單則自動按需補抓
  useEffect(() => {
    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth();
    const pad = (n) => String(n).padStart(2, '0');

    let neededStartDate = getTodayLocalDate();
    if (selectedBookkeepingDate && selectedBookkeepingDate < neededStartDate) {
      neededStartDate = selectedBookkeepingDate;
    }
    if (selectedMonthlyReportMonth && selectedMonthlyReportMonth !== 'all') {
      const mStart = `${selectedMonthlyReportMonth}-01`;
      if (mStart < neededStartDate) neededStartDate = mStart;
    }
    if (reportRangeType === 'lastMonth') {
      const firstLast = new Date(y, m - 1, 1);
      const d = `${firstLast.getFullYear()}-${pad(firstLast.getMonth() + 1)}-01`;
      if (d < neededStartDate) neededStartDate = d;
    } else if (reportRangeType === '6months') {
      const d6 = new Date(y, m - 5, 1);
      const d = `${d6.getFullYear()}-${pad(d6.getMonth() + 1)}-01`;
      if (d < neededStartDate) neededStartDate = d;
    } else if (reportRangeType === '1year' || reportRangeType === 'all') {
      neededStartDate = '2026-07-01';
    } else if (reportRangeType === 'custom' && reportCustomStartDate) {
      if (reportCustomStartDate < neededStartDate) neededStartDate = reportCustomStartDate;
    }

    if (activeTab === 'variable' && variableCostRange === 'all') {
      neededStartDate = '2026-07-01';
    }

    if (activeTab === 'cost_analysis' && costAnalysisStartDate) {
      if (costAnalysisStartDate < neededStartDate) neededStartDate = costAnalysisStartDate;
    }

    if (!isAllHistoryLoaded && oldestLoadedOrderDateRef.current && neededStartDate < oldestLoadedOrderDateRef.current) {
      ensureOrdersLoadedUntil(neededStartDate);
    }
    if (!isAllPurchasesLoaded && oldestLoadedPurchaseDateRef.current && neededStartDate < oldestLoadedPurchaseDateRef.current) {
      ensurePurchasesLoadedUntil(neededStartDate);
    }
  }, [
    selectedBookkeepingDate,
    selectedMonthlyReportMonth,
    reportRangeType,
    reportCustomStartDate,
    activeTab,
    variableCostRange,
    costAnalysisStartDate,
    oldestLoadedOrderDate,
    isAllHistoryLoaded,
    isAllPurchasesLoaded,
    ensureOrdersLoadedUntil,
    ensurePurchasesLoadedUntil
  ]);

  // Fetch purchases from Supabase (Initial lightweight load: explicit 35-day time range + limit 300)
  const fetchPurchases = async () => {
    try {
      const initialStartDate = new Date(Date.now() - 35 * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
      const { data, error } = await supabase
        .from('purchases')
        .select('*')
        .gte('date', initialStartDate)
        .order('id', { ascending: false })
        .limit(300);
      if (error) throw error;
      if (data) {
        oldestLoadedPurchaseDateRef.current = initialStartDate;
        setPurchases(mapRawPurchasesForStore(data));
        setIsPurchasesOnCloud(true);
      }
    } catch (err) {
      console.warn("Supabase purchases fallback in BookkeepingView:", err.message);
      setPurchases([]);
      setIsPurchasesOnCloud(false);
    }
  };

  const updateClosedDatesOnCloud = async (newClosedDates) => {
    try {
      const closedKey = prefixNameForStore('SYSTEM_SETTING_CLOSED_DATES', storeCode);
      const { data: existing } = await supabase.from('menu_items').select('id, description').eq('name', closedKey);
      if (existing && existing.length > 0) {
        await supabase.from('menu_items').update({
          description: JSON.stringify(newClosedDates)
        }).eq('name', closedKey);
      } else {
        await supabase.from('menu_items').insert([{
          name: closedKey,
          price: 0,
          category: 'settings',
          description: JSON.stringify(newClosedDates)
        }]);
      }
    } catch (e) {
      console.error("Failed to sync closed dates to cloud:", e);
    }
  };

  // Fetch fixed costs from Supabase
  const fetchFixedCosts = async () => {
    try {
      const { data, error } = await supabase.from('fixed_costs').select('*').order('id', { ascending: false });
      if (error) throw error;
      if (data) {
        const currentCode = (storeCode || 'dragon').toLowerCase();
        const storeFixedCosts = data.filter(fc => {
          if (currentCode === 'dragon') {
            return !fc.name?.startsWith('[') || fc.name?.startsWith('[dragon] ');
          }
          if (currentCode === 'luzhou' || currentCode === 'luzhou7') {
            return fc.name?.startsWith('[luzhou] ') || fc.name?.startsWith('[luzhou7] ');
          }
          return fc.name?.startsWith(`[${currentCode}] `);
        });

        const mapped = storeFixedCosts.map(fc => ({
          id: String(fc.id),
          name: stripNameForStore(fc.name, storeCode),
          cost: Number(fc.cost),
          startDate: parseFixedCostStartDate(fc),
          expiryDate: fc.expiry_date
        }));
        setFixedCosts(mapped);
        setIsFixedCostsOnCloud(true);
      }
    } catch (err) {
      console.warn("Supabase fixed_costs fallback to localStorage in BookkeepingView:", err.message);
      setFixedCosts([]);
      setIsFixedCostsOnCloud(false);
    }
  };

  // 💡 Fetch Operating Expenses from Cloud
  const fetchExpenses = async () => {
    try {
      const expKey = prefixNameForStore('SYSTEM_SETTING_OPERATING_EXPENSES', storeCode);
      let { data } = await supabase.from('menu_items').select('id, description').eq('name', expKey);
      if ((!data || data.length === 0) && storeCode !== 'dragon') {
        const fallbackRes = await supabase.from('menu_items').select('id, description').eq('name', 'SYSTEM_SETTING_OPERATING_EXPENSES');
        data = fallbackRes.data;
      }
      if (data && data.length > 0) {
        const parsed = JSON.parse(data[0].description);
        if (Array.isArray(parsed)) {
          setExpenses(parsed);
          localStorage.setItem(`${storeCode}_restaurant_expenses`, JSON.stringify(parsed));
        }
      }
    } catch (err) {
      console.warn("Failed to fetch expenses from cloud:", err);
    }
  };

  const saveExpensesToCloud = async (updated) => {
    try {
      setExpenses(updated);
      localStorage.setItem(`${storeCode}_restaurant_expenses`, JSON.stringify(updated));
      const expKey = prefixNameForStore('SYSTEM_SETTING_OPERATING_EXPENSES', storeCode);
      const { data: exist } = await supabase.from('menu_items').select('id, description').eq('name', expKey);
      if (exist && exist.length > 0) {
        await supabase.from('menu_items').update({
          description: JSON.stringify(updated)
        }).eq('name', expKey);
      } else {
        await supabase.from('menu_items').insert([{
          name: expKey,
          description: JSON.stringify(updated),
          price: 0,
          category: 'settings',
          image: ''
        }]);
      }
    } catch (err) {
      console.error("Failed to save expenses to cloud:", err);
    }
  };

  const handleAddExpense = async (e) => {
    e.preventDefault();
    if (!expName.trim()) {
      alert("請輸入費用項目名稱！");
      return;
    }
    const costNum = parseFloat(expAmount);
    if (isNaN(costNum) || costNum <= 0) {
      alert("請輸入大於 0 的支出金額！");
      return;
    }

    let updated;
    if (editingExpenseId) {
      updated = expenses.map(item => item.id === editingExpenseId ? {
        ...item,
        date: expDate,
        category: expCategory,
        name: expName.trim(),
        amount: costNum,
        paymentMethod: expPaymentMethod,
        status: expStatus,
        note: expNote.trim(),
        updatedAt: new Date().toISOString()
      } : item);
      setEditingExpenseId(null);
    } else {
      const newExp = {
        id: `exp_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
        date: expDate,
        category: expCategory,
        name: expName.trim(),
        amount: costNum,
        paymentMethod: expPaymentMethod,
        status: expStatus,
        note: expNote.trim(),
        createdAt: new Date().toISOString()
      };
      updated = [newExp, ...expenses];
    }

    await saveExpensesToCloud(updated);
    setExpName('');
    setExpAmount('');
    setExpNote('');
    alert(editingExpenseId ? "✓ 費用支出修改成功！" : "🎉 費用支出登記成功，已即時同步至雲端！");
  };

  const handleDeleteExpense = async (id) => {
    if (!window.confirm("確定要刪除這筆費用支出記錄嗎？")) return;
    const updated = expenses.filter(e => e.id !== id);
    await saveExpensesToCloud(updated);
  };

  const handleEditExpense = (item) => {
    setEditingExpenseId(item.id);
    setExpDate(item.date);
    setExpCategory(item.category || '水電瓦斯');
    setExpName(item.name);
    setExpAmount(String(item.amount));
    setExpPaymentMethod(item.paymentMethod || '現金');
    setExpStatus(item.status || 'paid');
    setExpNote(item.note || '');
    const formEl = document.getElementById('expense-form');
    if (formEl) formEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const handleCancelEditExpense = () => {
    setEditingExpenseId(null);
    setExpName('');
    setExpAmount('');
    setExpNote('');
  };

  const handleToggleExpenseStatus = async (item) => {
    const nextStatus = item.status === 'paid' ? 'pending' : 'paid';
    const updated = expenses.map(e => e.id === item.id ? { ...e, status: nextStatus } : e);
    await saveExpensesToCloud(updated);
  };

  const saveVendorsToCloud = async (updatedVendors) => {
    try {
      const vendorKey = prefixNameForStore('SYSTEM_SETTING_VENDORS_V2', storeCode);
      const { data: exist } = await supabase.from('menu_items').select('id, description').eq('name', vendorKey);
      if (exist && exist.length > 0) {
        await supabase.from('menu_items').update({
          description: JSON.stringify(updatedVendors)
        }).eq('name', vendorKey);
      } else {
        await supabase.from('menu_items').insert([{
          name: vendorKey,
          description: JSON.stringify(updatedVendors),
          price: 0,
          category: 'settings',
          image: ''
        }]);
      }
    } catch (err) {
      console.error("Failed to save vendors to cloud:", err);
    }
  };

  const lastCloudInvJsonRef = useRef('');
  const lastCloudLogsJsonRef = useRef('');
  const lastCloudProcJsonRef = useRef('');
  const lastCloudCondsJsonRef = useRef('');

  const fetchInventoryFromCloud = async () => {
    try {
      const { data, error } = await supabase
        .from('menu_items')
        .select('id, name, description')
        .like('name', '%SYSTEM_SETTING_%');
      if (error) throw error;
      if (data) {
        const storeItems = filterItemsByStore(data, storeCode);
        
        const profileItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_STORE_PROFILE');
        if (profileItem && profileItem.description) {
          try {
            const parsed = JSON.parse(profileItem.description);
            setStoreProfile(parsed);
            if (parsed.storeName) {
              setStoreName(parsed.storeName);
              try { localStorage.setItem(`${storeCode}_store_name`, parsed.storeName); } catch (e) {}
            }
          } catch (e) {}
        } else {
          const nameItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_STORE_NAME');
          if (nameItem && nameItem.description) {
            setStoreName(nameItem.description);
            try { localStorage.setItem(`${storeCode}_store_name`, nameItem.description); } catch (e) {}
          } else {
            setStoreName(getStoreDisplayName(storeCode));
          }
        }

        const receiptItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_RECEIPT_CONFIG');
        if (receiptItem && receiptItem.description) {
          try {
            setReceiptConfig(JSON.parse(receiptItem.description));
          } catch (e) {}
        }

        const invItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_INVENTORY');
        if (invItem && invItem.description) {
          try {
            const parsed = JSON.parse(invItem.description);
            if (Array.isArray(parsed) && parsed.length > 0) {
              lastCloudInvJsonRef.current = JSON.stringify(parsed);
              setInventory(parsed);
            } else if (storeCode === 'dragon') {
              setInventory(defaultInventory);
            } else {
              const masterInv = data.find(i => i.name === 'SYSTEM_SETTING_INVENTORY');
              if (masterInv && masterInv.description) {
                const mParsed = JSON.parse(masterInv.description);
                setInventory(mParsed.length > 0 ? mParsed : defaultInventory);
              } else {
                setInventory(defaultInventory);
              }
            }
          } catch (e) {
            setInventory(storeCode === 'dragon' ? defaultInventory : []);
          }
        } else {
          // Check localStorage or master store fallback
          const localInv = localStorage.getItem(`${storeCode}_restaurant_inventory`);
          if (localInv) {
            try {
              const parsed = JSON.parse(localInv);
              setInventory(parsed && parsed.length > 0 ? parsed : (storeCode === 'dragon' ? defaultInventory : []));
            } catch (e) {
              setInventory(storeCode === 'dragon' ? defaultInventory : []);
            }
          } else {
            const masterInv = data.find(i => i.name === 'SYSTEM_SETTING_INVENTORY');
            if (masterInv && masterInv.description) {
              try {
                const parsed = JSON.parse(masterInv.description);
                setInventory(parsed && parsed.length > 0 ? parsed : defaultInventory);
              } catch (e) {
                setInventory(storeCode === 'dragon' ? defaultInventory : []);
              }
            } else {
              setInventory(storeCode === 'dragon' ? defaultInventory : []);
            }
          }
        }

        const logsItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_INVENTORY_LOGS');
        if (logsItem && logsItem.description) {
          try {
            const parsedLogs = JSON.parse(logsItem.description);
            lastCloudLogsJsonRef.current = JSON.stringify(parsedLogs);
            setInventoryLogs(parsedLogs);
          } catch (e) { setInventoryLogs([]); }
        } else {
          setInventoryLogs([]);
        }

        const processedItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_PROCESSED_ORDERS');
        if (processedItem && processedItem.description) {
          try {
            const parsedProc = JSON.parse(processedItem.description);
            lastCloudProcJsonRef.current = JSON.stringify(parsedProc);
            setProcessedOrderIds(parsedProc);
          } catch (e) { setProcessedOrderIds([]); }
        } else {
          setProcessedOrderIds([]);
        }

        const condsItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_CONDIMENTS_AVAILABILITY');
        if (condsItem && condsItem.description) {
          try {
            const parsedConds = JSON.parse(condsItem.description);
            lastCloudCondsJsonRef.current = JSON.stringify(parsedConds);
            setCondimentsAvailability(parsedConds);
          } catch (e) { setCondimentsAvailability({}); }
        }

        const cashAuditsItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_CASH_AUDITS');
        if (cashAuditsItem && cashAuditsItem.description) {
          try {
            const parsed = JSON.parse(cashAuditsItem.description);
            setCashAudits(parsed);
            localStorage.setItem(`${storeCode}_restaurant_cash_audits`, JSON.stringify(parsed));
          } catch (e) {}
        } else {
          setCashAudits([]);
        }

        const closedDatesItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_CLOSED_DATES');
        if (closedDatesItem && closedDatesItem.description) {
          try {
            const cloudClosed = JSON.parse(closedDatesItem.description);
            setClosedDates(cloudClosed);
          } catch (e) { setClosedDates([]); }
        } else {
          setClosedDates([]);
        }
        
        const tagsItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_VENDOR_EVAL_TAGS');
        if (tagsItem && tagsItem.description) {
          try {
            const parsed = JSON.parse(tagsItem.description);
            setVendorEvalTags(parsed);
            localStorage.setItem(`${storeCode}_restaurant_vendor_eval_tags`, JSON.stringify(parsed));
          } catch (e) {}
        }

        const batchTmplItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_BATCH_YIELD_TEMPLATES');
        if (batchTmplItem && batchTmplItem.description) {
          try {
            const parsed = JSON.parse(batchTmplItem.description);
            setBatchYieldTemplates(parsed);
            localStorage.setItem(`${storeCode}_restaurant_batch_templates`, JSON.stringify(parsed));
          } catch (e) {}
        }

        const batchLogsItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_MONTHLY_BATCH_LOGS');
        if (batchLogsItem && batchLogsItem.description) {
          try {
            const parsed = JSON.parse(batchLogsItem.description);
            setMonthlyBatchLogs(parsed);
            localStorage.setItem(`${storeCode}_restaurant_monthly_batch_logs`, JSON.stringify(parsed));
          } catch (e) {}
        }

        const reportVisibilityItem = storeItems.find(i => i.name === prefixNameForStore('SYSTEM_SETTING_MONTHLY_REPORT_VISIBILITY', storeCode) || i.name === 'SYSTEM_SETTING_MONTHLY_REPORT_VISIBILITY');
        if (reportVisibilityItem && reportVisibilityItem.description) {
          try {
            const parsed = JSON.parse(reportVisibilityItem.description);
            setMonthlyReportVisibility(prev => ({ ...prev, ...parsed }));
            localStorage.setItem(`${storeCode}_monthly_report_visibility`, JSON.stringify(parsed));
            localStorage.setItem('monthly_report_visibility', JSON.stringify(parsed));
          } catch (e) {}
        }

        const vendorsItem = storeItems.find(i => i.name === 'SYSTEM_SETTING_VENDORS_V2');
        if (vendorsItem && vendorsItem.description) {
          try {
            const parsed = JSON.parse(vendorsItem.description);
            if (Array.isArray(parsed) && parsed.length > 0) {
              setVendors(parsed);
            } else if (storeCode === 'dragon') {
              setVendors(defaultVendors);
            } else {
              const masterVendors = data.find(i => i.name === 'SYSTEM_SETTING_VENDORS_V2');
              if (masterVendors && masterVendors.description) {
                const mParsed = JSON.parse(masterVendors.description);
                setVendors(mParsed.length > 0 ? mParsed : defaultVendors);
              } else {
                setVendors(defaultVendors);
              }
            }
          } catch (e) {
            setVendors(storeCode === 'dragon' ? defaultVendors : []);
          }
        } else {
          const localVendors = localStorage.getItem(`${storeCode}_restaurant_vendors`) || localStorage.getItem('restaurant_vendors_v2');
          if (localVendors) {
            try {
              const parsed = JSON.parse(localVendors);
              setVendors(parsed && parsed.length > 0 ? parsed : (storeCode === 'dragon' ? defaultVendors : []));
            } catch (e) {
              setVendors(storeCode === 'dragon' ? defaultVendors : []);
            }
          } else {
            const masterVendors = data.find(i => i.name === 'SYSTEM_SETTING_VENDORS_V2');
            if (masterVendors && masterVendors.description) {
              try {
                const parsed = JSON.parse(masterVendors.description);
                setVendors(parsed && parsed.length > 0 ? parsed : defaultVendors);
              } catch (e) {
                setVendors(storeCode === 'dragon' ? defaultVendors : []);
              }
            } else {
              setVendors(storeCode === 'dragon' ? defaultVendors : []);
            }
          }
        }
      }
    } catch (e) {
      console.error("Failed to load inventory settings from cloud:", e);
    } finally {
      setIsInventoryLoaded(true);
    }
  };

  useEffect(() => {
    fetchOrders();
    fetchPurchases();
    fetchFixedCosts();
    fetchExpenses();
    fetchMenuItems();
    fetchInventoryFromCloud();
  }, [storeCode]);

  // Sync closedDates across storage updates (e.g. from cashier closing shop)
  useEffect(() => {
    const handleStorageChange = () => {
      setClosedDates(JSON.parse(localStorage.getItem(`${storeCode}_restaurant_closed_dates`) || (storeCode === 'dragon' ? localStorage.getItem('restaurant_closed_dates') : null) || '[]'));
    };
    window.addEventListener('storage', handleStorageChange);
    return () => window.removeEventListener('storage', handleStorageChange);
  }, []);

  // Sync form purchase date with selected viewing date
  useEffect(() => {
    setPurchaseDate(selectedBookkeepingDate);
  }, [selectedBookkeepingDate]);

  // Save inventory to local storage & cloud on changes (skipping initial load & realtime echo)
  useEffect(() => {
    if (!isInventoryLoaded) return;
    if (!inventory || inventory.length === 0) return;
    const invJson = JSON.stringify(inventory);
    localStorage.setItem(`${storeCode}_restaurant_inventory`, invJson);
    if (invJson === lastCloudInvJsonRef.current) return;
    lastCloudInvJsonRef.current = invJson;
    const syncInv = async () => {
      try {
        const invKey = prefixNameForStore('SYSTEM_SETTING_INVENTORY', storeCode);
        const { data } = await supabase.from('menu_items').select('id').eq('name', invKey);
        if (data && data.length > 0) {
          await supabase.from('menu_items').update({ description: invJson }).eq('id', data[0].id);
        } else {
          await supabase.from('menu_items').insert([{ name: invKey, price: 0, category: 'settings', description: invJson }]);
        }
      } catch (e) {
        console.error("Failed to sync inventory to cloud:", e);
      }
    };
    syncInv();
  }, [inventory, isInventoryLoaded, storeCode]);

  // Save processed order IDs to local storage & cloud on changes (skipping initial load & realtime echo)
  useEffect(() => {
    if (!isInventoryLoaded) return;
    const procJson = JSON.stringify(processedOrderIds);
    localStorage.setItem(`${storeCode}_restaurant_processed_orders`, procJson);
    if (procJson === lastCloudProcJsonRef.current) return;
    lastCloudProcJsonRef.current = procJson;
    const syncProcessed = async () => {
      try {
        const procKey = prefixNameForStore('SYSTEM_SETTING_PROCESSED_ORDERS', storeCode);
        const { data } = await supabase.from('menu_items').select('id').eq('name', procKey);
        if (data && data.length > 0) {
          await supabase.from('menu_items').update({ description: procJson }).eq('id', data[0].id);
        } else {
          await supabase.from('menu_items').insert([{ name: procKey, price: 0, category: 'settings', description: procJson }]);
        }
      } catch (e) {
        console.error("Failed to sync processed orders to cloud:", e);
      }
    };
    syncProcessed();
  }, [processedOrderIds, isInventoryLoaded, storeCode]);

  // Save inventory logs to local storage & cloud on changes (skipping initial load & realtime echo)
  useEffect(() => {
    if (!isInventoryLoaded) return;
    const logsJson = JSON.stringify(inventoryLogs);
    localStorage.setItem(`${storeCode}_restaurant_inventory_logs`, logsJson);
    if (logsJson === lastCloudLogsJsonRef.current) return;
    lastCloudLogsJsonRef.current = logsJson;
    const syncLogs = async () => {
      try {
        const logsKey = prefixNameForStore('SYSTEM_SETTING_INVENTORY_LOGS', storeCode);
        const { data } = await supabase.from('menu_items').select('id').eq('name', logsKey);
        if (data && data.length > 0) {
          await supabase.from('menu_items').update({ description: logsJson }).eq('id', data[0].id);
        } else {
          await supabase.from('menu_items').insert([{ name: logsKey, price: 0, category: 'settings', description: logsJson }]);
        }
      } catch (e) {
        console.error("Failed to sync logs to cloud:", e);
      }
    };
    syncLogs();
  }, [inventoryLogs, isInventoryLoaded, storeCode]);

  // Save condiments availability to local storage & cloud on changes (skipping initial load & realtime echo)
  useEffect(() => {
    if (!isInventoryLoaded) return;
    const condsJson = JSON.stringify(condimentsAvailability);
    localStorage.setItem('condiments_availability', condsJson);
    if (condsJson === lastCloudCondsJsonRef.current) return;
    lastCloudCondsJsonRef.current = condsJson;
    const syncConds = async () => {
      try {
        const condKey = prefixNameForStore('SYSTEM_SETTING_CONDIMENTS_AVAILABILITY', storeCode);
        const { data } = await supabase.from('menu_items').select('id').eq('name', condKey);
        if (data && data.length > 0) {
          await supabase.from('menu_items').update({ description: condsJson }).eq('id', data[0].id);
        } else {
          await supabase.from('menu_items').insert([{ name: condKey, price: 0, category: 'settings', description: condsJson }]);
        }
      } catch (e) {
        console.error("Failed to sync condiments to cloud:", e);
      }
    };
    syncConds();
  }, [condimentsAvailability, isInventoryLoaded]);

  // Process completed/received orders to decrease inventory automatically (肉包、皮蛋、飲品、加料等)
  useEffect(() => {
    if (!isInventoryLoaded) return;
    if (orders.length === 0) return;
    processBatchPendingOrders(orders, storeCode);
  }, [orders, isInventoryLoaded, storeCode]);

  // Listen for PostgreSQL database changes in real-time (incremental updates to avoid 700KB full table reloads & ping-pong loops)
  useEffect(() => {
    const ordersChannel = supabase.channel('bookkeeping-orders')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, (payload) => {
        if (payload.eventType === 'UPDATE' && payload.new) {
          const storeNew = filterOrdersByStore([payload.new], storeCode);
          if (storeNew.length > 0) {
            const mapped = formatSupabaseOrder(payload.new);
            if (mapped) {
              setOrders(prev => prev.map(o => String(o.id) === String(mapped.id) ? mapped : o));
            }
          }
        } else if (payload.eventType === 'INSERT' && payload.new) {
          const storeNew = filterOrdersByStore([payload.new], storeCode);
          if (storeNew.length > 0) {
            const mapped = formatSupabaseOrder(payload.new);
            if (mapped && !mapped.is_test) {
              setOrders(prev => [mapped, ...prev.filter(o => String(o.id) !== String(mapped.id))]);
            }
          }
        } else if (payload.eventType === 'DELETE') {
          fetchOrders();
        }
      })
      .subscribe();

    const purchasesChannel = supabase.channel('bookkeeping-purchases')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'purchases' }, () => {
        fetchPurchases();
      })
      .subscribe();

    const fixedCostsChannel = supabase.channel('bookkeeping-fixed-costs')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'fixed_costs' }, () => {
        fetchFixedCosts();
      })
      .subscribe();

    const invKey = prefixNameForStore('SYSTEM_SETTING_INVENTORY', storeCode);
    const logsKey = prefixNameForStore('SYSTEM_SETTING_INVENTORY_LOGS', storeCode);
    const inventoryChannel = supabase.channel(`bookkeeping-inventory-${storeCode}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'menu_items', filter: `name=eq.${invKey}` }, (payload) => {
        if (payload?.new?.description) {
          try {
            const parsed = JSON.parse(payload.new.description);
            if (Array.isArray(parsed)) {
              const jsonStr = JSON.stringify(parsed);
              if (jsonStr !== lastCloudInvJsonRef.current) {
                lastCloudInvJsonRef.current = jsonStr;
                setInventory(parsed);
              }
            }
          } catch (e) {}
        }
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'menu_items', filter: `name=eq.${logsKey}` }, (payload) => {
        if (payload?.new?.description) {
          try {
            const parsed = JSON.parse(payload.new.description);
            if (Array.isArray(parsed)) {
              const jsonStr = JSON.stringify(parsed);
              if (jsonStr !== lastCloudLogsJsonRef.current) {
                lastCloudLogsJsonRef.current = jsonStr;
                setInventoryLogs(parsed);
              }
            }
          } catch (e) {}
        }
      })
      .subscribe();

    return () => {
      supabase.removeChannel(ordersChannel);
      supabase.removeChannel(purchasesChannel);
      supabase.removeChannel(fixedCostsChannel);
      supabase.removeChannel(inventoryChannel);
    };
  }, []);

  // Open edit modal for sales bookkeeping record
  const handleOpenEditBookkeepingOrderModal = (order) => {
    setEditingBookkeepingOrder(order);
    setEditOrderTotal(String(order.total || 0));
    setEditOrderType(order.type || 'dine-in');
    setEditOrderCust(order.customerName || '');
    setEditOrderPayment(order.paymentMethod || '現金');
    setEditOrderRemarks(order.remarks || '');
    setEditOrderCashier(order.cashier || '店長 (Admin)');
    setEditOrderItems(Array.isArray(order.items) ? order.items.map(i => ({ ...i })) : []);
  };

  const handleSaveBookkeepingOrderEdit = async (e) => {
    e.preventDefault();
    if (!editingBookkeepingOrder) return;

    if (editOrderItems.length === 0) {
      if (!window.confirm("⚠️ 此訂單目前沒有加入任何餐點品項，確定要儲存為「無明細訂單」嗎？\n（建議點選下方「➕ 加入品項」補登商品，以利正確計算銷量與食材成本）")) {
        return;
      }
    }

    try {
      const numericId = Number(editingBookkeepingOrder.id);
      const newTotal = Number(editOrderTotal) || 0;
      
      const updatedItemsPayload = {
        cart: editOrderItems,
        source: editingBookkeepingOrder.source || 'pos',
        storeCode: storeCode,
        cashier: editOrderCashier.trim() || '店長 (Admin)',
        remarks: editOrderRemarks.trim(),
        pickupTime: editingBookkeepingOrder.pickupTime || '',
        customerName: editOrderCust.trim(),
        customerPhone: editingBookkeepingOrder.customerPhone || '',
        paymentMethod: editOrderPayment.trim()
      };

      const { error } = await supabase
        .from('orders')
        .update({
          total: newTotal,
          type: editOrderType,
          items: updatedItemsPayload
        })
        .eq('id', isNaN(numericId) ? editingBookkeepingOrder.id : numericId);

      if (error) throw error;

      alert("🎉 帳目流水訂單修改成功！");
      setEditingBookkeepingOrder(null);
      fetchOrders();
    } catch (err) {
      console.error("Failed to save bookkeeping order edit:", err);
      alert("修改失敗：" + (err.message || "請檢查網路連線"));
    }
  };

  // Soft-delete sales bookkeeping record
  const handleDeleteBookkeepingOrder = async (orderId, currentRemarks) => {
    if (!window.confirm("警告：您確定要刪除此筆已完成的營業流水帳紀錄嗎？\n此操作將從當日營收中扣除，且刪除歷程將被存檔記錄！")) {
      return;
    }

    const reason = window.prompt("請輸入刪除此帳目紀錄的緣由 (必要)：");
    if (!reason || !reason.trim()) {
      alert("必須輸入刪除緣由才能進行刪除！");
      return;
    }

    try {
      const targetOrder = orders.find(o => String(o.id) === String(orderId));
      if (!targetOrder) throw new Error("找不到該筆訂單");

      const updatedItems = {
        cart: targetOrder.items,
        cashier: targetOrder.cashier,
        remarks: `${targetOrder.remarks || ''} [已刪除 - 原因: ${reason.trim()}]`,
        pickupTime: targetOrder.pickupTime,
        customerName: targetOrder.customerName,
        customerPhone: targetOrder.customerPhone,
        paymentMethod: targetOrder.paymentMethod
      };

      const numericId = Number(orderId);
      const { error } = await supabase.from('orders').update({
        status: 'deleted',
        items: updatedItems
      }).eq('id', isNaN(numericId) ? orderId : numericId);
      
      if (error) throw error;
      alert("已成功刪除該筆帳目紀錄！");
      localStorage.setItem('pos_order_deleted_sync', String(Date.now()));
      window.dispatchEvent(new Event('storage'));
      fetchOrders();
    } catch (err) {
      console.error("Failed to soft-delete order in BookkeepingView:", err);
      // LocalStorage fallback
      const savedOrders = JSON.parse(localStorage.getItem('restaurant_orders') || '[]');
      const updated = savedOrders.map(o => {
        if (o.id === orderId) {
          return { ...o, status: 'deleted', remarks: `${o.remarks || ''} [已刪除 - 原因: ${reason.trim()}]` };
        }
        return o;
      });
      localStorage.setItem('restaurant_orders', JSON.stringify(updated));
      localStorage.setItem('pos_order_deleted_sync', String(Date.now()));
      window.dispatchEvent(new Event('storage'));
      fetchOrders();
      alert("已由本機存檔執行軟刪除！");
    }
  };

  // Restore previously voided / deleted order back to active
  const handleRestoreBookkeepingOrder = async (order) => {
    if (!window.confirm(`⚠️ 確定要將已作廢訂單【${order.serialNum || order.id}】復原嗎？\n復原後金額 (NT$ ${order.total}) 將重新計回當日營業額，並同步恢復顯示於 POS 系統中。`)) {
      return;
    }

    try {
      const numericId = Number(order.id);
      const nowStr = new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
      const cleanedRemarks = (order.remarks || '')
        .replace(/\[(已刪除|POS作廢)[^\]]*\]/g, '')
        .trim();
      const restoredRemarks = `${cleanedRemarks} [已復原 ${nowStr}]`.trim();

      const updatedItems = {
        cart: order.items || [],
        source: order.source || 'pos',
        storeCode: storeCode,
        cashier: order.cashier || '店長 (Admin)',
        customerName: order.customerName || '',
        customerPhone: order.customerPhone || '',
        pickupTime: order.pickupTime || '',
        paymentMethod: order.paymentMethod || 'cash',
        remarks: restoredRemarks
      };

      // Restore status: customer orders go to 'received' or 'completed', pos orders go to 'completed'
      const targetStatus = order.source === 'customer' ? 'received' : 'completed';

      const { error } = await supabase.from('orders').update({
        status: targetStatus,
        items: updatedItems
      }).eq('id', isNaN(numericId) ? order.id : numericId);

      if (error) throw error;

      localStorage.setItem('pos_order_deleted_sync', String(Date.now()));
      window.dispatchEvent(new Event('storage'));
      fetchOrders();
      alert(`🎉 訂單【${order.serialNum || order.id}】已成功復原！營業額已即時加回，並已同步回 POS。`);
    } catch (err) {
      console.error("Failed to restore order in BookkeepingView:", err);
      alert("復原訂單失敗：" + (err.message || "請檢查網路連線"));
    }
  };


  // Helper to sync purchase to inventory
  const updateInventoryFromPurchase = (vendor, itemName, qtyText, dateText, timeText) => {
    const numericQty = parseFloat(qtyText.replace(/[^0-9.]/g, '')) || 0;
    const mappedName = mapPurchaseToInventory(itemName);

    if (mappedName && numericQty > 0) {
      setInventory(prev => {
        const updated = prev.map(item => {
          if (item.name === mappedName) {
            return { ...item, qty: Number((item.qty + numericQty).toFixed(2)) };
          }
          return item;
        });
        localStorage.setItem('restaurant_inventory', JSON.stringify(updated));
        return updated;
      });

      // Create inventory log
      const newLog = {
        id: `LOG-PUR-${Date.now()}`,
        time: timeText,
        date: dateText,
        itemName: mappedName,
        type: '採購進貨(聯動)',
        change: `+${numericQty}`,
        unit: mapPurchaseUnit(itemName),
        remarks: `進貨登記聯動 [廠商: ${vendor}]`
      };
      setInventoryLogs(prev => {
        const updatedLogs = [newLog, ...prev].slice(0, 50);
        localStorage.setItem('restaurant_inventory_logs', JSON.stringify(updatedLogs));
        return updatedLogs;
      });
    }
  };

  // Update inventory item settings (unit, current quantity, and minStock threshold)
  const handleSaveInvItemSettings = (e) => {
    e.preventDefault();
    if (!editingInvItem) return;

    const minStockVal = Number(editInvMinStock);
    if (isNaN(minStockVal) || minStockVal < 0) {
      alert("安全警戒線必須是有效的數字！");
      return;
    }

    const currentQtyVal = editInvQty !== '' ? Number(editInvQty) : editingInvItem.qty;
    if (isNaN(currentQtyVal) || currentQtyVal < 0) {
      alert("目前庫存數量必須是有效的數字（可為 0）！");
      return;
    }

    setInventory(prev => {
      const updated = prev.map(item => {
        if (item.name === editingInvItem.name) {
          return {
            ...item,
            qty: Math.max(0, currentQtyVal),
            unit: editInvUnit.trim(),
            minStock: minStockVal,
            isWatched: editInvIsWatched !== false
          };
        }
        return item;
      });
      localStorage.setItem('restaurant_inventory', JSON.stringify(updated));
      return updated;
    });

    // Add log if qty changed
    if (currentQtyVal !== editingInvItem.qty) {
      const newLog = {
        id: `LOG-${Date.now()}`,
        time: new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' }),
        date: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }),
        itemName: editingInvItem.name,
        type: '編輯修正',
        change: `重設為 ${currentQtyVal}`,
        unit: editInvUnit.trim(),
        remarks: '在物料設定中直接修改數量'
      };
      setInventoryLogs(prev => {
        const updatedLogs = [newLog, ...prev].slice(0, 50);
        localStorage.setItem('restaurant_inventory_logs', JSON.stringify(updatedLogs));
        return updatedLogs;
      });
    }

    alert(`物料「${editingInvItem.name}」的設定與庫存已更新！`);
    setEditingInvItem(null);
  };

  // Helper for manual adjustment submission
  const handleManualInventoryAdjustment = (e) => {
    e.preventDefault();
    if (!adjItemName || adjQty === '' || adjQty === null) return;
    const qtyVal = Number(adjQty);
    if (isNaN(qtyVal) || (adjType === 'set' ? qtyVal < 0 : qtyVal <= 0)) {
      alert("請輸入有效的數量！" + (adjType === 'set' ? "（重設數量可為 0 或大於 0 的數值）" : "（增減數量需大於 0）"));
      return;
    }

    const targetItem = inventory.find(i => i.name === adjItemName);
    if (!targetItem) return;

    let newQty = targetItem.qty;
    let typeLabel = '';
    if (adjType === 'add') {
      newQty = Number((targetItem.qty + qtyVal).toFixed(2));
      typeLabel = '手動補貨';
    } else if (adjType === 'sub') {
      newQty = Math.max(0, Number((targetItem.qty - qtyVal).toFixed(2)));
      typeLabel = '損耗扣除';
    } else if (adjType === 'set') {
      newQty = Math.max(0, qtyVal);
      typeLabel = '盤點修正/歸零';
    }

    const updatedInventory = inventory.map(item => {
      if (item.name === adjItemName) {
        return { ...item, qty: newQty };
      }
      return item;
    });
    setInventory(updatedInventory);
    localStorage.setItem(`${storeCode}_restaurant_inventory`, JSON.stringify(updatedInventory));

    const newLog = {
      id: `LOG-${Date.now()}`,
      time: new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' }),
      date: new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }),
      itemName: adjItemName,
      type: typeLabel,
      change: adjType === 'set' ? `重設為 ${qtyVal}` : `${adjType === 'add' ? '+' : '-'}${qtyVal}`,
      unit: targetItem.unit,
      remarks: adjRemarks.trim() || (adjType === 'set' && qtyVal === 0 ? '庫存清零/耗盡' : '無備註')
    };
    const updatedLogs = [newLog, ...inventoryLogs].slice(0, 50);
    setInventoryLogs(updatedLogs);
    localStorage.setItem('restaurant_inventory_logs', JSON.stringify(updatedLogs));

    setAdjQty('');
    setAdjRemarks('');
    alert("庫存盤點調整成功！目前數量已更新為：" + newQty + " " + targetItem.unit);
  };

  // Add Purchase (Variable Cost)
  const handleAddPurchase = async (e) => {
    e.preventDefault();
    
    // Resolve vendor name fallback
    let vendorName = purchaseVendor;
    if (!vendorName || !vendorName.trim()) {
      const matched = vendors.find(v => v.id === selectedVendorId);
      if (matched) {
        vendorName = matched.name;
      }
    }
    
    if (!vendorName || !vendorName.trim()) {
      alert("請先選擇或新增進貨廠商！");
      return;
    }
    if (!purchaseQty || !purchaseQty.trim()) {
      alert("請輸入數量或重量！");
      return;
    }
    if (!purchaseCost) {
      alert("請輸入支出金額！");
      return;
    }

    const time = new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });
    const costNum = Number(purchaseCost);

    const purchaseObj = {
      purchase_id: `PUR-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`,
      date: purchaseDate,
      time,
      vendor: vendorName.trim(),
      item_name: prefixNameForStore(purchaseItemName, storeCode),
      quantity: purchaseQty.trim(),
      cost: costNum,
      status: purchaseStatus
    };

    // 1. 樂觀即時更新 (Optimistic UI Update) - 立即更新畫面與庫存，輸入框秒清空免等待！
    const tempId = `PUR-${Date.now()}`;
    const localObj = {
      id: tempId,
      date: purchaseDate,
      time,
      vendor: vendorName.trim(),
      itemName: purchaseItemName,
      quantity: purchaseQty.trim(),
      cost: costNum,
      status: purchaseStatus
    };

    // 立即推入本機清單並觸發原物料庫存聯動
    setPurchases(prev => [localObj, ...prev]);
    updateInventoryFromPurchase(vendorName.trim(), purchaseItemName, purchaseQty.trim(), purchaseDate, time);

    // 立即清空輸入欄位，讓店員無需等待可秒接下一筆輸入
    setPurchaseSelectedTags([]);
    setPurchaseQualityNote('');
    setPurchaseRating(5);
    setPurchaseQty('');
    setPurchaseCost('');

    // 2. 背景非同步同步至雲端資料庫 (Supabase)，免除整表重新拉取延遲
    try {
      const { data, error } = await supabase.from('purchases').insert([purchaseObj]).select();
      if (error) throw error;
      if (data && data.length > 0) {
        const realId = String(data[0].id);
        setPurchases(prev => prev.map(p => p.id === tempId ? { ...p, id: realId } : p));
      }
    } catch (err) {
      console.error("Failed to add purchase in BookkeepingView:", err);
      // 網路或雲端異常時本機自動備份
      const localBackup = [localObj, ...purchases];
      localStorage.setItem(`${storeCode}_restaurant_purchases`, JSON.stringify(localBackup));
    }
  };

  // Save / Delete Manual Revenue
  const handleSaveManualRevenue = async (date, amount) => {
    const key = date.length === 7 ? `${date}-01` : date;
    const updated = {
      ...manualRevenues,
      [key]: Number(amount) || 0
    };
    
    // Save locally first
    setManualRevenues(updated);
    localStorage.setItem('restaurant_manual_revenues', JSON.stringify(updated));

    try {
      const { data: exist } = await supabase.from('menu_items').select('id, description').eq('name', 'SYSTEM_SETTING_MANUAL_REVENUE');
      if (exist && exist.length > 0) {
        const { error } = await supabase.from('menu_items').update({
          description: JSON.stringify(updated)
        }).eq('name', 'SYSTEM_SETTING_MANUAL_REVENUE');
        if (error) throw error;
      } else {
        const { error } = await supabase.from('menu_items').insert([{
          name: 'SYSTEM_SETTING_MANUAL_REVENUE',
          description: JSON.stringify(updated),
          price: 0,
          category: 'system',
          image: ''
        }]);
        if (error) throw error;
      }
      alert(`${date} 的手動登錄人工營業額更新成功！`);
      setShowManualRevModal(false);
    } catch (err) {
      alert("同步雲端失敗（已儲存於本機）：" + err.message);
    }
  };

  const handleDeleteManualRevenue = async (date) => {
    if (!window.confirm(`確定要清除 ${date} 的所有手動登錄人工營業額嗎？`)) return;
    const key = date.length === 7 ? `${date}-01` : date;
    const updated = { ...manualRevenues };
    delete updated[key];
    
    // Save locally first
    setManualRevenues(updated);
    localStorage.setItem('restaurant_manual_revenues', JSON.stringify(updated));

    try {
      const { data: exist } = await supabase.from('menu_items').select('id, description').eq('name', 'SYSTEM_SETTING_MANUAL_REVENUE');
      if (exist && exist.length > 0) {
        const { error } = await supabase.from('menu_items').update({
          description: JSON.stringify(updated)
        }).eq('name', 'SYSTEM_SETTING_MANUAL_REVENUE');
        if (error) throw error;
      } else {
        const { error } = await supabase.from('menu_items').insert([{
          name: 'SYSTEM_SETTING_MANUAL_REVENUE',
          description: JSON.stringify(updated),
          price: 0,
          category: 'system',
          image: ''
        }]);
        if (error) throw error;
      }
      alert(`${date} 的手動登錄人工營業額已成功清除！`);
    } catch (err) {
      alert("同步雲端失敗（已於本機清除）：" + err.message);
    }
  };

  // 🍲 Batch Yield Helper Functions
  const saveBatchTemplatesToCloud = async (templates) => {
    try {
      const tmplKey = prefixNameForStore('SYSTEM_SETTING_BATCH_YIELD_TEMPLATES', storeCode);
      const { data: exist } = await supabase.from('menu_items').select('id, description').eq('name', tmplKey);
      if (exist && exist.length > 0) {
        await supabase.from('menu_items').update({ description: JSON.stringify(templates) }).eq('name', tmplKey);
      } else {
        await supabase.from('menu_items').insert([{ name: tmplKey, price: 0, category: 'settings', description: JSON.stringify(templates) }]);
      }
    } catch (e) {
      console.error("Failed to save batch templates to cloud:", e);
    }
  };

  const saveMonthlyBatchLogsToCloud = async (logs) => {
    try {
      const logsKey = prefixNameForStore('SYSTEM_SETTING_MONTHLY_BATCH_LOGS', storeCode);
      const { data: exist } = await supabase.from('menu_items').select('id, description').eq('name', logsKey);
      if (exist && exist.length > 0) {
        await supabase.from('menu_items').update({ description: JSON.stringify(logs) }).eq('name', logsKey);
      } else {
        await supabase.from('menu_items').insert([{ name: logsKey, price: 0, category: 'settings', description: JSON.stringify(logs) }]);
      }
    } catch (e) {
      console.error("Failed to save monthly batch logs to cloud:", e);
    }
  };

  // 🍲 大單位物料換算與每日/每月批次輔助計算
  const getBatchPotsForMonth = (m, tmplId) => {
    const mData = monthlyBatchLogs?.[m];
    if (!mData) return 0;
    const daily = mData.daily;
    if (daily && typeof daily === 'object' && Object.keys(daily).length > 0) {
      let sum = 0;
      let hasDailyEntry = false;
      Object.values(daily).forEach(d => {
        if (d && d[tmplId] !== undefined && d[tmplId] !== null) {
          sum += parseFloat(d[tmplId]) || 0;
          hasDailyEntry = true;
        }
      });
      if (hasDailyEntry) return Math.round(sum * 10) / 10;
    }
    return Math.round((parseFloat(mData[tmplId]) || 0) * 10) / 10;
  };

  const getBatchCostForMonth = (m, tmplId, fallbackCost = 0) => {
    const mData = monthlyBatchLogs?.[m];
    if (!mData) return 0;
    const daily = mData.daily;
    if (daily && typeof daily === 'object' && Object.keys(daily).length > 0) {
      let totalCost = 0;
      let hasDailyEntry = false;
      Object.values(daily).forEach(d => {
        if (d && d[tmplId] !== undefined && d[tmplId] !== null) {
          const cnt = parseFloat(d[tmplId]) || 0;
          const costUnit = Number(d[tmplId + '_cost']) || Number(mData[tmplId + '_cost']) || fallbackCost;
          totalCost += cnt * costUnit;
          hasDailyEntry = true;
        }
      });
      if (hasDailyEntry) return Math.round(totalCost);
    }
    const directCnt = parseFloat(mData[tmplId]) || 0;
    const costUnit = Number(mData[tmplId + '_cost']) || fallbackCost;
    return Math.round(directCnt * costUnit);
  };

  const getBatchDailyDaysCount = (m, tmplId) => {
    const mData = monthlyBatchLogs?.[m];
    if (!mData || !mData.daily) return 0;
    let days = 0;
    Object.values(mData.daily).forEach(d => {
      if (d && Number(d[tmplId]) > 0) {
        days += 1;
      }
    });
    return days;
  };

  const handleSaveDailyBatchLog = (dateStr, tmplId, count, cost, notes) => {
    if (!dateStr) return;
    const ym = dateStr.slice(0, 7);
    const numCount = parseFloat(count) || 0;
    const currentLogs = monthlyBatchLogs || {};
    const monthData = currentLogs[ym] || {};
    const dailyLogs = { ...(monthData.daily || {}) };

    if (numCount <= 0) {
      if (dailyLogs[dateStr]) {
        const nextDayData = { ...dailyLogs[dateStr] };
        delete nextDayData[tmplId];
        delete nextDayData[`${tmplId}_cost`];
        delete nextDayData[`${tmplId}_notes`];
        if (Object.keys(nextDayData).length === 0) {
          delete dailyLogs[dateStr];
        } else {
          dailyLogs[dateStr] = nextDayData;
        }
      }
    } else {
      dailyLogs[dateStr] = {
        ...(dailyLogs[dateStr] || {}),
        [tmplId]: Math.round(numCount * 10) / 10,
        [`${tmplId}_cost`]: Number(cost) || 0,
        [`${tmplId}_notes`]: (notes || '').trim()
      };
    }

    // Recompute sum of daily logs for this month
    let monthlySum = 0;
    let hasDaily = false;
    Object.keys(dailyLogs).forEach(d => {
      if (dailyLogs[d] && dailyLogs[d][tmplId] !== undefined) {
        monthlySum += parseFloat(dailyLogs[d][tmplId]) || 0;
        hasDaily = true;
      }
    });
    monthlySum = Math.round(monthlySum * 10) / 10;

    const updated = {
      ...currentLogs,
      [ym]: {
        ...monthData,
        daily: dailyLogs,
        [tmplId]: hasDaily ? monthlySum : (monthData[tmplId] || 0)
      }
    };

    setMonthlyBatchLogs(updated);
    localStorage.setItem(`${storeCode}_restaurant_monthly_batch_logs`, JSON.stringify(updated));
    saveMonthlyBatchLogsToCloud(updated);
    return updated;
  };

  const handleDeleteDailyBatchLog = (dateStr, tmplId) => {
    return handleSaveDailyBatchLog(dateStr, tmplId, 0, 0, '');
  };

  const handleSaveBatchLog = (e) => {
    if (e && e.preventDefault) e.preventDefault();
    const count = parseFloat(batchLogCount) || 0;
    if (count <= 0) {
      alert("請輸入有效的製作數量（大於 0 的鍋數/桶數，最小單位為 0.5 鍋）！");
      return;
    }
    const cleanCount = Math.round(count * 10) / 10;
    const currentLogs = monthlyBatchLogs || {};
    const updated = {
      ...currentLogs,
      [batchLogMonth]: {
        ...(currentLogs[batchLogMonth] || {}),
        [batchLogTemplateId]: cleanCount,
        [`${batchLogTemplateId}_cost`]: Number(batchLogCost) || 0,
        [`${batchLogTemplateId}_notes`]: (batchLogNotes || '').trim()
      }
    };
    setMonthlyBatchLogs(updated);
    localStorage.setItem(`${storeCode}_restaurant_monthly_batch_logs`, JSON.stringify(updated));
    saveMonthlyBatchLogsToCloud(updated);
    setShowBatchLogModal(false);
    alert(`🎉 成功儲存 ${batchLogMonth} 月份製作量：${cleanCount} 鍋/桶！`);
  };

  const handleSaveBatchTemplate = (e) => {
    e.preventDefault();
    if (!tmplName || !tmplName.trim()) {
      alert("請輸入物料名稱！");
      return;
    }
    const newTmpl = {
      id: editingBatchTemplate ? editingBatchTemplate.id : ('tmpl_' + Date.now()),
      name: tmplName.trim(),
      batchUnit: (tmplUnit || '').trim() || '大鍋',
      category: (tmplCat || '').trim() || 'mee-sua',
      portionSpecs: [
        { label: (tmplSmallLabel || '').trim() || '小碗', weight: 1.0, isBase: true },
        { label: (tmplBigLabel || '').trim() || '大碗', weight: Number(tmplBigWeight) || 1.35, isBase: false }
      ],
      expectedPortions: Number(tmplExpectedPortions) || 40,
      batchCost: Number(tmplCost) || 0,
      note: (tmplNote || '').trim()
    };

    const currentTmpls = batchYieldTemplates || [];
    let updated = [];
    if (editingBatchTemplate) {
      updated = currentTmpls.map(t => t.id === editingBatchTemplate.id ? newTmpl : t);
    } else {
      updated = [...currentTmpls, newTmpl];
    }

    setBatchYieldTemplates(updated);
    localStorage.setItem(`${storeCode}_restaurant_batch_templates`, JSON.stringify(updated));
    saveBatchTemplatesToCloud(updated);
    setShowBatchTemplateModal(false);
    setEditingBatchTemplate(null);
    alert("🎉 大單位物料模板儲存成功！");
  };

  const handleDeleteBatchTemplate = (id, name) => {
    if (window.confirm(`確定要刪除大單位模板「${name}」嗎？`)) {
      const currentTmpls = batchYieldTemplates || [];
      const updated = currentTmpls.filter(t => t.id !== id);
      setBatchYieldTemplates(updated);
      localStorage.setItem(`${storeCode}_restaurant_batch_templates`, JSON.stringify(updated));
      saveBatchTemplatesToCloud(updated);
    }
  };

  // Delete Purchase (Variable Cost)
  const handleDeletePurchase = async (id) => {
    if (!window.confirm('確定要刪除這筆變動成本支出嗎？')) return;

    try {
      const { error } = await supabase.from('purchases').delete().eq('id', id);
      if (error) throw error;
      fetchPurchases();
      alert("已成功從雲端資料庫刪除該筆進貨支出！");
    } catch (err) {
      console.error("Failed to delete purchase in BookkeepingView:", err);
      const updated = purchases.filter(p => p.id !== id);
      setPurchases(updated);
      localStorage.setItem(`${storeCode}_restaurant_purchases`, JSON.stringify(updated));
      fetchPurchases();
    }
  };

  // Open Edit Purchase Modal
  const handleOpenEditPurchase = (purchase) => {
    setEditingPurchase(purchase);
    setEditPurchaseDate(purchase.date || '');
    setEditPurchaseVendor(purchase.vendor || '');
    setEditPurchaseItemName(purchase.itemName || purchase.item_name || '');
    setEditPurchaseQty(purchase.quantity || '');
    setEditPurchaseCost(String(purchase.cost ?? ''));
    setEditPurchaseStatus(purchase.status || 'paid');
    setEditPurchaseRating(purchase.rating || 5);
    setEditPurchaseQualityNote(purchase.qualityNote || purchase.quality_note || '');
    setShowEditPurchaseModal(true);
  };

  // Save Edited Purchase (Variable Cost)
  const handleSaveEditPurchase = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    if (!editingPurchase) return;
    if (!editPurchaseDate) return alert("請輸入進貨日期！");
    if (!editPurchaseVendor.trim()) return alert("請輸入進貨廠商！");
    if (!editPurchaseItemName.trim()) return alert("請輸入品項名稱！");
    if (!editPurchaseQty.trim()) return alert("請輸入數量或重量！");
    if (editPurchaseCost === '' || isNaN(Number(editPurchaseCost))) return alert("請輸入有效支出金額！");

    const costNum = Number(editPurchaseCost);
    const targetId = editingPurchase.id;

    // Optimistic local update (zero wait)
    const updatedPurchase = {
      ...editingPurchase,
      date: editPurchaseDate,
      vendor: editPurchaseVendor.trim(),
      itemName: editPurchaseItemName.trim(),
      quantity: editPurchaseQty.trim(),
      cost: costNum,
      status: editPurchaseStatus,
      rating: editPurchaseRating,
      qualityNote: editPurchaseQualityNote.trim()
    };

    setPurchases(prev => prev.map(p => String(p.id) === String(targetId) ? updatedPurchase : p));
    setShowEditPurchaseModal(false);
    setEditingPurchase(null);

    // Sync to Supabase in background
    try {
      const updatePayload = {
        date: editPurchaseDate,
        vendor: editPurchaseVendor.trim(),
        item_name: prefixNameForStore(editPurchaseItemName.trim(), storeCode),
        quantity: editPurchaseQty.trim(),
        cost: costNum,
        status: editPurchaseStatus,
        rating: editPurchaseRating,
        quality_note: editPurchaseQualityNote.trim()
      };
      const { error } = await supabase.from('purchases').update(updatePayload).eq('id', targetId);
      if (error) throw error;
    } catch (err) {
      console.error("Failed to update purchase in Supabase:", err);
      // Fallback local storage
      const current = purchases.map(p => String(p.id) === String(targetId) ? updatedPurchase : p);
      localStorage.setItem(`${storeCode}_restaurant_purchases`, JSON.stringify(current));
    }
  };

  // Toggle / Update Purchase Payment Status (paid <-> unpaid)
  const handleTogglePurchaseStatus = async (id, currentStatus) => {
    const nextStatus = currentStatus === 'paid' ? 'unpaid' : 'paid';
    
    try {
      const { error } = await supabase.from('purchases').update({ status: nextStatus }).eq('id', id);
      if (error) throw error;
      fetchPurchases();
    } catch (err) {
      console.error("Failed to update purchase payment status in Supabase:", err);
      const updated = purchases.map(p => p.id === id ? { ...p, status: nextStatus } : p);
      setPurchases(updated);
      localStorage.setItem(`${storeCode}_restaurant_purchases`, JSON.stringify(updated));
      fetchPurchases();
    }
  };

  // Add or Edit Fixed Cost
  const handleAddFixedCost = async (e) => {
    e.preventDefault();
    if (!fcName.trim() || !fcCost || !fcExpiry) return;
    if (fcStart && fcExpiry && fcStart > fcExpiry) {
      alert("開始生效日不能晚於有效到期期限！");
      return;
    }

    const costNum = Number(fcCost);
    const encodedFreq = fcStart ? `monthly|start:${fcStart}` : 'monthly';

    if (editingFixedCostId) {
      if (isFixedCostsOnCloud) {
        try {
          const { error } = await supabase.from('fixed_costs').update({
            name: prefixNameForStore(fcName.trim(), storeCode),
            cost: costNum,
            frequency: encodedFreq,
            expiry_date: fcExpiry
          }).eq('id', editingFixedCostId);
          if (error) throw error;
          fetchFixedCosts();
        } catch (err) {
          console.error("Failed to update fixed cost in BookkeepingView:", err);
          alert("修改固定成本失敗！");
        }
      } else {
        const updated = fixedCosts.map(fc => fc.id === editingFixedCostId ? {
          ...fc,
          name: fcName.trim(),
          cost: costNum,
          startDate: fcStart || '',
          expiryDate: fcExpiry
        } : fc);
        setFixedCosts(updated);
        localStorage.setItem('restaurant_fixed_costs', JSON.stringify(updated));
        fetchFixedCosts();
      }
      setEditingFixedCostId(null);
    } else {
      if (isFixedCostsOnCloud) {
        try {
          const { error } = await supabase.from('fixed_costs').insert([{
            name: prefixNameForStore(fcName.trim(), storeCode),
            cost: costNum,
            frequency: encodedFreq,
            expiry_date: fcExpiry
          }]);
          if (error) throw error;
          fetchFixedCosts();
        } catch (err) {
          console.error("Failed to add fixed cost in BookkeepingView:", err);
          alert("新增固定成本失敗！若您尚未在 Supabase 中建立 fixed_costs 資料表，請依指示執行 SQL 建立資料表並關閉 RLS。");
        }
      } else {
        const newFC = {
          id: `FC-${Date.now()}`,
          name: fcName.trim(),
          cost: costNum,
          startDate: fcStart || '',
          expiryDate: fcExpiry
        };
        const updated = [newFC, ...fixedCosts];
        setFixedCosts(updated);
        localStorage.setItem('restaurant_fixed_costs', JSON.stringify(updated));
        fetchFixedCosts();
      }
    }

    setFcName('');
    setFcCost('');
    setFcStart('');
    setFcExpiry('');
  };

  // Delete Fixed Cost
  const handleDeleteFixedCost = async (id) => {
    if (!window.confirm('確定要刪除這筆固定成本項目嗎？')) return;

    if (isFixedCostsOnCloud) {
      try {
        const { error } = await supabase.from('fixed_costs').delete().eq('id', id);
        if (error) throw error;
        fetchFixedCosts();
      } catch (err) {
        console.error("Failed to delete fixed cost in BookkeepingView:", err);
        alert("刪除固定成本失敗！");
      }
    } else {
      const updated = fixedCosts.filter(fc => fc.id !== id);
      setFixedCosts(updated);
      localStorage.setItem('restaurant_fixed_costs', JSON.stringify(updated));
      fetchFixedCosts();
    }
  };

  // Re-open store for editing (requires admin code)
  const handleReopenShop = () => {
    if (window.confirm("警告：您確定要重開此日期的帳目嗎？\n重開帳目後，該日流水明細將再次鎖定。")) {
      const pwd = window.prompt("請輸入管理員對帳密碼以重開：");
      if (pwd === '8888') {
        const updated = closedDates.filter(d => d !== selectedBookkeepingDate);
        setClosedDates(updated);
        localStorage.setItem('restaurant_closed_dates', JSON.stringify(updated));
        window.dispatchEvent(new Event('storage'));
        updateClosedDatesOnCloud(updated);
        
        // Also update Supabase orders to sync other devices (RLS-friendly update instead of delete)
        supabase.from('orders').select('id, created_at, items').order('id', { ascending: false }).limit(200)
          .then(({ data }) => {
            if (data) {
              const matched = data.find(o => {
                const itemsData = typeof o.items === 'string' ? JSON.parse(o.items) : o.items;
                if (itemsData?.customerName !== 'SYSTEM_STORE_CLOSE') return false;
                const d = new Date(o.created_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
                return d === selectedBookkeepingDate;
              });
              if (matched) {
                const itemsData = typeof matched.items === 'string' ? JSON.parse(matched.items) : matched.items;
                itemsData.customerName = 'SYSTEM_STORE_OPEN';
                supabase.from('orders').update({
                  items: itemsData
                }).eq('id', matched.id)
                  .then(({ error }) => {
                    if (error) console.error("Failed to update store close to open in Supabase orders:", error);
                  });
              }
            }
          });

        alert("帳目已成功重開，流水已被鎖定。");
      } else if (pwd !== null) {
        alert("密碼錯誤，重開失敗！");
      }
    }
  };

  // Print Daily Closing Report
  const handlePrintDailyClosingReport = () => {
    const avgOrderVal = completedOrders.length > 0 ? Math.round(totalRevenue / completedOrders.length) : 0;
    const manualRev = Number(manualRevenues[selectedBookkeepingDate]) || 0;
    const dailyData = {
      date: selectedBookkeepingDate,
      cashier: '店長 (Admin)',
      totalRevenue,
      cashRevenue,
      onlineRevenue,
      uberRevenue,
      manualRevenue: manualRev,
      totalOrders: completedOrders.length,
      dineInCount: totalDineIn,
      takeoutCount: totalTakeout,
      uberCount: totalUber,
      avgOrderValue: avgOrderVal,
      topItems: sortedItems
    };

    printDailyClosingReport(dailyData, {
      ...storeProfile,
      storeName: storeName || storeProfile.storeName
    });
  };

  // Export Daily Ledger CSV
  const handleExportCSV = () => {
    if (completedOrders.length === 0) {
      alert('該日無交易明細可供匯出！');
      return;
    }
    
    let csvContent = "\uFEFF";
    csvContent += `當日營業總額 (營業額):,NT$ ${totalRevenue},訂單總筆數:,${completedOrders.length} 筆,現金營業額:,NT$ ${cashRevenue},線上營業額:,NT$ ${onlineRevenue},外送實收營業額:,NT$ ${deliveryRevenue} (Uber: NT$ ${uberRevenue} / 熊貓: NT$ ${pandaRevenue})\n\n`;
    csvContent += "時間,流水號,類型,顧客姓名/桌號,實收金額(NT$),付款方式,購買明細\n";
    
    completedOrders.forEach(order => {
      const time = order.time;
      const serial = order.serialNum || order.id.slice(-6);
      const isUber = order.type === 'uber' || order.type === 'ubereats' || order.paymentMethod === 'ubereats' || String(order.serialNum || '').startsWith('U-');
      const isPanda = order.type === 'foodpanda' || order.type === 'panda' || order.paymentMethod === 'foodpanda' || String(order.serialNum || '').startsWith('P-');
      const type = isUber ? '外送 (Uber)' : (isPanda ? '外送 (熊貓)' : (order.type === 'delivery' ? '外送' : (order.type === 'dine-in' ? '內用' : '現場外帶')));
      const name = (order.customerName || '').replace(/,/g, ' ');
      const total = order.total;
      const payment = isUber ? 'Uber線上結清' : (isPanda ? '熊貓線上結清' : (order.paymentMethod === 'online' ? '線上付' : '現金付'));
      const itemsStr = (order.items || []).map(item => `${item.name}x${item.quantity}`).join(' | ');
      
      csvContent += `${time},${serial},${type},${name},${total},${payment},"${itemsStr}"\n`;
    });
    
    csvContent += `\n合計,,${completedOrders.length} 筆,,${totalRevenue},,\n`;

    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.setAttribute("href", url);
    link.setAttribute("download", `${storeName}_當日營業額與對帳明細_${selectedBookkeepingDate}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  // --- foodpanda (熊貓外送) CSV 解析與匯入模組 ---
  // --- foodpanda (熊貓外送) CSV 解析與匯入模組 ---
  const parseCSV = (text) => {
    const cleanText = text.replace(/^\uFEFF/, '').trim();
    if (!cleanText) return [];

    // 自動偵測欄位分隔符號 (判斷逗號、分號或定位點)
    const sampleLine = cleanText.split(/\r\n|\n|\r/)[0] || '';
    let delimiter = ',';
    if (!sampleLine.includes(',') && sampleLine.includes(';')) {
      delimiter = ';';
    } else if (!sampleLine.includes(',') && sampleLine.includes('\t')) {
      delimiter = '\t';
    }

    const rows = [];
    let currentRow = [];
    let currentVal = '';
    let insideQuotes = false;

    for (let i = 0; i < cleanText.length; i++) {
      const char = cleanText[i];
      const nextChar = cleanText[i + 1];

      if (char === '"') {
        if (insideQuotes && nextChar === '"') {
          currentVal += '"';
          i++;
        } else {
          insideQuotes = !insideQuotes;
        }
      } else if (char === delimiter && !insideQuotes) {
        currentRow.push(currentVal.trim());
        currentVal = '';
      } else if ((char === '\r' || char === '\n') && !insideQuotes) {
        if (char === '\r' && nextChar === '\n') {
          i++;
        }
        currentRow.push(currentVal.trim());
        if (currentRow.some(c => c !== '')) {
          rows.push(currentRow);
        }
        currentRow = [];
        currentVal = '';
      } else {
        currentVal += char;
      }
    }
    if (currentVal || currentRow.length > 0) {
      currentRow.push(currentVal.trim());
      if (currentRow.some(c => c !== '')) {
        rows.push(currentRow);
      }
    }
    return rows;
  };

  const parseFoodpandaItems = (itemsStr, subtotal = 0) => {
    if (!itemsStr) return [];
    const regex = /(\d+)\s+([^,]+?)(?:,|$)/g;
    const items = [];
    let match;
    while ((match = regex.exec(itemsStr)) !== null) {
      const qty = parseInt(match[1], 10) || 1;
      const name = match[2].trim();
      items.push({
        id: items.length + 1,
        name: name,
        quantity: qty,
        price: 0,
        totalPrice: 0,
        specs: name.includes('大') ? ['大碗'] : (name.includes('小') ? ['小碗'] : [])
      });
    }
    if (items.length === 0 && itemsStr.trim()) {
      const parts = itemsStr.split(',');
      parts.forEach((p, idx) => {
        const trimmed = p.trim();
        if (trimmed) {
          items.push({
            id: idx + 1,
            name: trimmed,
            quantity: 1,
            price: 0,
            totalPrice: 0,
            specs: trimmed.includes('大') ? ['大碗'] : []
          });
        }
      });
    }
    const totalQty = items.reduce((sum, item) => sum + item.quantity, 0);
    if (totalQty > 0 && subtotal > 0) {
      const avgPrice = Math.round((subtotal / totalQty) * 10) / 10;
      let allocated = 0;
      items.forEach((item, idx) => {
        if (idx === items.length - 1) {
          const itemTotal = Math.round(subtotal - allocated);
          item.totalPrice = itemTotal;
          item.price = item.quantity > 0 ? Math.round(itemTotal / item.quantity) : itemTotal;
        } else {
          const itemTotal = Math.round(avgPrice * item.quantity);
          item.totalPrice = itemTotal;
          item.price = avgPrice;
          allocated += itemTotal;
        }
      });
    }
    return items;
  };

  const handlePandaFileSelect = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      try {
        const buffer = event.target.result;
        // 先嘗試以 UTF-8 解碼
        let text = '';
        try {
          text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
        } catch (err) {
          text = '';
        }

        // 檢查是否含有亂碼 (\uFFFD) 或完全沒有出現常見中英關鍵字（可能為 Excel 在 Windows 上另存的 ANSI/Big5 編碼）
        const hasGarbled = text.includes('\uFFFD');
        const lower = text.toLowerCase();
        const hasKeywords = lower.includes('訂單') || lower.includes('order') || lower.includes('foodpanda');
        if (hasGarbled || !hasKeywords) {
          try {
            const big5Text = new TextDecoder('big5').decode(buffer);
            if (big5Text.includes('訂單') || big5Text.toLowerCase().includes('order')) {
              text = big5Text;
            }
          } catch (e) {
            // big5 解碼失敗，保留原 utf-8 text
          }
        }
        processPandaCSV(text);
      } catch (err) {
        alert('解析熊貓 CSV 報表失敗: ' + err.message);
      }
    };
    reader.readAsArrayBuffer(file);
    e.target.value = '';
  };

  const processPandaCSV = (csvText) => {
    const rows = parseCSV(csvText);
    if (!rows || rows.length < 2) {
      alert('CSV 檔案內容為空或無法辨識！請確認是否為有效報表。');
      return;
    }

    // 尋找真正的標題列 (跳過可能的檔案前置備註、篩選條件或空白行)
    let headerRowIdx = -1;
    for (let i = 0; i < Math.min(rows.length, 10); i++) {
      const row = rows[i];
      const rowStr = row.map(c => String(c || '').trim()).join(' ').toLowerCase();
      if ((rowStr.includes('訂單') || rowStr.includes('order')) && 
          (rowStr.includes('id') || rowStr.includes('時間') || rowStr.includes('time') || rowStr.includes('狀態') || rowStr.includes('status') || rowStr.includes('小計') || rowStr.includes('subtotal') || rowStr.includes('營收') || rowStr.includes('revenue'))) {
        headerRowIdx = i;
        break;
      }
    }
    if (headerRowIdx === -1) headerRowIdx = 0;

    const rawHeaders = rows[headerRowIdx].map(h => (h || '').trim().replace(/^["']|["']$/g, ''));

    // 智慧欄位搜尋工具：支援完全相符、移除空白比對、包含關鍵字、不分大小寫、中英文別名
    const findCol = (aliases) => {
      for (const alias of aliases) {
        const cleanAlias = alias.replace(/\s+/g, '').toLowerCase();
        // 1. 完全相同比對 (移除空白與不分大小寫)
        const exactIdx = rawHeaders.findIndex(h => h.replace(/\s+/g, '').toLowerCase() === cleanAlias);
        if (exactIdx !== -1) return exactIdx;
      }
      for (const alias of aliases) {
        const cleanAlias = alias.replace(/\s+/g, '').toLowerCase();
        // 2. 包含比對
        const containIdx = rawHeaders.findIndex(h => h.replace(/\s+/g, '').toLowerCase().includes(cleanAlias));
        if (containIdx !== -1) return containIdx;
      }
      return -1;
    };

    const idIdx = findCol(['訂單 ID', '訂單ID', '訂單編號', '訂單號', '訂單序號', 'Order ID', 'OrderID', 'Order Id', 'order_id', 'Order #']);
    const timeIdx = findCol(['接收訂單時間', '訂單接收時間', '接單時間', '訂單時間', '接受時間', '下單時間', '建立時間', 'Order received at', 'Order placement time', 'Order received time', 'Order time', 'Received time', 'Order placed at', 'Created at']);
    const subtotalIdx = findCol(['小計', '餐點小計', '訂單小計', '餐點金額', 'Subtotal', 'Sub total', 'Food subtotal']);
    const commissionIdx = findCol(['佣金', '平台佣金', '抽成', '手續費', 'Commission', 'Commission fee']);
    const netIdx = findCol(['預計營收', '實收金額', '店家淨營收', '實收', '淨營收', '預計收益', '商家營收', '淨額', 'Estimated earnings', 'Payout Amount', 'Estimated revenue', 'Vendor payout', 'Net sales', 'Net payout', 'Payout', 'Net amount']);
    const paidIdx = findCol(['付款金額', '實付金額', '消費者支付', 'Payout Amount', 'Paid amount', 'Collected amount', 'Customer paid']);
    const statusIdx = findCol(['訂單狀態', '狀態', 'Order status', 'Status']);
    const cancelIdx = findCol(['取消原因', '廢單原因', 'Cancellation reason', 'Cancel reason']);
    const itemsIdx = findCol(['訂單品項', '餐點品項', '品項明細', '品項', '餐點', 'Order items', 'Order Items', 'Items', 'Item details', 'Dishes']);

    if (idIdx === -1 || timeIdx === -1) {
      const previewCols = rawHeaders.filter(Boolean).slice(0, 10).join('、');
      alert(`無法識別此 CSV 欄位！\n\n系統讀取到的欄位標題為：\n[${previewCols || '無有效欄位'}]\n\n請確認：\n1. 請確認這是從 foodpanda 商家後台「訂單」頁面匯出的「訂單明細」CSV（需含訂單 ID 與接單時間），請勿使用「財務結算對帳單」或「發票」報表。\n2. 若此檔案曾在 Excel 中編輯過，請確認標題列未被更名或刪除。\n3. 若語系為其他語言，系統已自動支援中英文，但需具備訂單 ID 與時間欄位。`);
      return;
    }

    // 取得現存所有訂單流水號與ID，以防重複匯入
    const existingSet = new Set(
      orders.map(o => String(o.serialNum || o.id || '')).filter(Boolean)
    );

    const candidates = [];
    let totalNet = 0;
    let totalSubtotal = 0;
    let totalComm = 0;
    let newCount = 0;
    let existingCount = 0;
    const dates = [];

    rows.slice(headerRowIdx + 1).forEach(row => {
      const rawOrderId = row[idIdx]?.trim();
      if (!rawOrderId) return;

      const orderNumber = rawOrderId.startsWith('P-') ? rawOrderId : `P-${rawOrderId}`;
      const timeStr = row[timeIdx]?.trim() || '';
      const subtotal = parseFloat(row[subtotalIdx]) || 0;
      const commission = parseFloat(row[commissionIdx]) || 0;

      // 嚴格優先以「預計營收」作為入帳之實收營業額（而非顧客小計）
      let netPayout = 0;
      if (netIdx !== -1 && row[netIdx] !== undefined && String(row[netIdx]).trim() !== '') {
        netPayout = parseFloat(row[netIdx]) || 0;
      } else if (paidIdx !== -1 && row[paidIdx] !== undefined && String(row[paidIdx]).trim() !== '') {
        netPayout = parseFloat(row[paidIdx]) || 0;
      } else {
        netPayout = Math.max(0, subtotal - commission);
      }

      const status = row[statusIdx]?.trim() || '訂單已送達';
      const cancelReason = (cancelIdx !== -1 && row[cancelIdx]) ? row[cancelIdx].trim() : '';
      const isCanceled = Boolean(cancelReason) || status.includes('取消') || status.toLowerCase().includes('cancel');
      const isExisting = existingSet.has(orderNumber) || existingSet.has(rawOrderId);

      let dateStr = '';
      let isoTime = '';
      if (timeStr) {
        const parts = timeStr.split(' ');
        dateStr = parts[0] || '';
        isoTime = `${timeStr.replace(' ', 'T')}:00+08:00`;
        if (dateStr) dates.push(dateStr);
      } else {
        isoTime = new Date().toISOString();
        dateStr = isoTime.split('T')[0];
        dates.push(dateStr);
      }

      const rawItems = itemsIdx !== -1 ? row[itemsIdx] : '';
      // 餐點明細金額分配以 netPayout（預計營收）為基準，確保各品項金額總和嚴格等於店家實收
      const parsedItems = parseFoodpandaItems(rawItems, netPayout);

      if (!isExisting && !isCanceled) {
        newCount++;
        totalNet += netPayout;
        totalSubtotal += subtotal;
        totalComm += commission;
      } else if (isExisting) {
        existingCount++;
      }

      candidates.push({
        rawOrderId,
        orderNumber,
        timeStr,
        dateStr,
        isoTime,
        subtotal,
        commission,
        netPayout,
        status,
        cancelReason,
        isCanceled,
        isExisting,
        cart: parsedItems,
        rawItems
      });
    });

    if (candidates.length === 0) {
      alert('未在此 CSV 中找到任何可解析的訂單資料！');
      return;
    }

    dates.sort();
    const dateRange = dates.length > 0 ? (dates[0] === dates[dates.length - 1] ? dates[0] : `${dates[0]} ~ ${dates[dates.length - 1]}`) : '';

    setPandaImportStats({
      totalRows: candidates.length,
      newOrders: newCount,
      existingOrders: existingCount,
      totalNet: Math.round(totalNet),
      totalSubtotal: Math.round(totalSubtotal),
      totalComm: Math.round(totalComm),
      dateRange
    });
    setPandaPreviewData(candidates);
    setShowPandaModal(true);
  };

  const handleConfirmImportPanda = async () => {
    const toImport = pandaPreviewData.filter(c => !c.isExisting && !c.isCanceled);
    if (toImport.length === 0) {
      alert('目前無可供匯入的新訂單（所有訂單皆已存在或為作廢訂單）。');
      return;
    }

    setIsImportingPanda(true);
    try {
      const payloads = toImport.map(c => ({
        order_number: c.orderNumber,
        total: c.netPayout, // 實收金額代入營收
        type: 'foodpanda',
        status: 'completed',
        payment_status: 'paid',
        created_at: c.isoTime,
        items: {
          source: 'foodpanda_csv',
          storeCode: storeCode || 'dragon',
          store_code: storeCode || 'dragon',
          customerName: 'foodpanda 熊貓外送',
          customerPhone: '',
          pickupTime: '',
          paymentMethod: 'foodpanda',
          originalTotal: c.subtotal,
          commission: c.commission,
          netPayout: c.netPayout,
          remarks: `熊貓單號: ${c.rawOrderId} (實收: $${c.netPayout}, 原價: $${c.subtotal}, 佣金: $${c.commission})`,
          cashier: 'foodpanda 報表匯入',
          cart: c.cart
        }
      }));

      // 分批 50 筆寫入 Supabase，確保高併發或大單時連線穩定
      const chunkSize = 50;
      for (let i = 0; i < payloads.length; i += chunkSize) {
        const chunk = payloads.slice(i, i + chunkSize);
        const { error } = await supabase.from('orders').insert(chunk);
        if (error) throw error;
      }

      // 重新讀取雲端最新訂單
      await fetchOrders();

      // 切換至匯入之最新日期方便立即對帳
      if (toImport[toImport.length - 1]?.dateStr) {
        setSelectedBookkeepingDate(toImport[toImport.length - 1].dateStr);
      }

      setShowPandaModal(false);
      alert(`🎉 成功匯入 ${payloads.length} 筆 foodpanda 熊貓訂單！\n店家實收金額合計 NT$ ${pandaImportStats.totalNet.toLocaleString()} 已正式計入營業額對帳報表。`);
    } catch (err) {
      console.error('Failed to import foodpanda orders:', err);
      alert('匯入失敗: ' + err.message);
    } finally {
      setIsImportingPanda(false);
    }
  };

  // 1. Memoized Completed Orders for Selected Viewing Date
  const completedOrders = useMemo(() => {
    return orders.filter(o => {
      const orderDate = new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
      return (o.status === 'completed' || o.status === 'received') && orderDate === selectedBookkeepingDate;
    });
  }, [orders, selectedBookkeepingDate]);

  // Memoized Deleted / Voided Orders for Viewing & Restoration
  const deletedOrders = useMemo(() => {
    return orders.filter(o => {
      if (o.status !== 'deleted') return false;
      if (showAllHistoryDeleted) return true;
      const orderDate = new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
      return orderDate === selectedBookkeepingDate;
    });
  }, [orders, selectedBookkeepingDate, showAllHistoryDeleted]);

  // 2. Memoized Daily Summary & Product BOM Costs
  const { 
    totalRevenue, 
    onlineRevenue, 
    uberRevenue,
    pandaRevenue,
    deliveryRevenue,
    uberGross,
    uberFee,
    pandaGross,
    pandaFee,
    deliveryMeeSuaBig,
    deliveryMeeSuaSmall,
    storeMeeSuaBig,
    storeMeeSuaSmall,
    cashRevenue, 
    totalDineIn, 
    totalTakeout, 
    totalDelivery,
    totalUber,
    totalPanda,
    dailyProductCost, 
    dailyGrossProfit, 
    dailyGrossMargin, 
    sortedItems 
  } = useMemo(() => {
    const todayManualRevenue = Number(manualRevenues[selectedBookkeepingDate]) || 0;
    const rev = completedOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0) + todayManualRevenue;

    const isUberOrder = (o) => (
      o.type === 'uber' ||
      o.type === 'ubereats' ||
      o.paymentMethod === 'ubereats' ||
      String(o.serialNum || o.order_number || '').startsWith('U-')
    );

    const isPandaOrder = (o) => (
      o.type === 'foodpanda' ||
      o.type === 'panda' ||
      o.paymentMethod === 'foodpanda' ||
      String(o.serialNum || o.order_number || '').startsWith('P-')
    );

    const isDelivery = (o) => isUberOrder(o) || isPandaOrder(o) || o.type === 'delivery';

    const uberOrders = completedOrders.filter(isUberOrder);
    const uberRev = uberOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    const uberCount = uberOrders.length;

    const pandaOrders = completedOrders.filter(isPandaOrder);
    const pandaRev = pandaOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    const pandaCount = pandaOrders.length;

    const deliveryOrders = completedOrders.filter(isDelivery);
    const deliveryRev = uberRev + pandaRev;
    const deliveryCount = deliveryOrders.length;

    const online = completedOrders
      .filter(o => !isDelivery(o) && (o.paymentMethod === 'online' || o.paymentMethod === 'linepay' || o.paymentMethod === 'jkopay' || o.paymentMethod === '線上付'))
      .reduce((sum, o) => sum + (Number(o.total) || 0), 0);

    // Physical cash drawer strictly excludes online payment and delivery platform revenues
    const cash = rev - online - deliveryRev;

    const dineIn = completedOrders.filter(o => o.type === 'dine-in' && !isDelivery(o)).length;
    const takeout = completedOrders.filter(o => o.type !== 'dine-in' && !isDelivery(o)).length;

    const prodCost = completedOrders.reduce((totalCost, order) => {
      const orderItems = Array.isArray(order.items) ? order.items : [];
      const orderCost = orderItems.reduce((sub, item) => sub + calculateItemCost(item), 0);
      return totalCost + orderCost;
    }, 0);

    const gross = rev - prodCost;
    const margin = rev > 0 ? ((gross / rev) * 100) : 0;

    const itemCounts = {};
    let deliveryMeeSuaBig = 0;
    let deliveryMeeSuaSmall = 0;
    let storeMeeSuaBig = 0;
    let storeMeeSuaSmall = 0;

    completedOrders.forEach(o => {
      const isDeliv = isDelivery(o);
      const oItems = Array.isArray(o.items) ? o.items : [];
      oItems.forEach(item => {
        const displayName = getItemDisplayNameWithSize(item);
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

        itemCounts[displayName] = (itemCounts[displayName] || 0) + q;

        if (!rawName.includes('肉包') && !rawName.includes('包子')) {
          if (upgradeStr.includes('肉包') || upgradeStr.includes('包子')) {
            const bunMultiplier = (upgradeStr.includes('2顆') || upgradeStr.includes('(2顆)') || upgradeStr.includes('2入') || upgradeStr.includes('兩顆') || upgradeStr.includes('大肉包 2顆') || upgradeStr.includes('大肉包(2顆)')) ? 2 : 1;
            itemCounts['肉包'] = (itemCounts['肉包'] || 0) + (q * bunMultiplier);
          }
        } else if (rawName.includes('+') && (rawName.includes('肉包') || rawName.includes('包子'))) {
          const bunMultiplier = (rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('(2顆)')) ? 2 : 1;
          itemCounts['肉包'] = (itemCounts['肉包'] || 0) + (q * bunMultiplier);
        }

        if (displayName.includes('麵線') || displayName.includes('羹')) {
          if (displayName.includes('(大碗)')) {
            if (isDeliv) deliveryMeeSuaBig += q;
            else storeMeeSuaBig += q;
          } else if (displayName.includes('(小碗)')) {
            if (isDeliv) deliveryMeeSuaSmall += q;
            else storeMeeSuaSmall += q;
          }
        }
      });
    });
    const sorted = Object.entries(itemCounts).sort((a, b) => b[1] - a[1]);

    const uberGross = uberOrders.reduce((sum, o) => {
      const orig = Number(o.items?.originalTotal) || Number(o.original_total) || 0;
      return sum + (orig > 0 ? orig : Math.round((Number(o.total) || 0) / (1 - 0.31)));
    }, 0);
    const uberFee = Math.max(0, uberGross - uberRev);

    const pandaGross = pandaOrders.reduce((sum, o) => {
      const orig = Number(o.items?.originalTotal) || Number(o.original_total) || 0;
      return sum + (orig > 0 ? orig : Math.round((Number(o.total) || 0) / (1 - 0.35)));
    }, 0);
    const pandaFee = Math.max(0, pandaGross - pandaRev);

    return {
      totalRevenue: rev,
      onlineRevenue: online,
      uberRevenue: uberRev,
      pandaRevenue: pandaRev,
      deliveryRevenue: deliveryRev,
      uberGross,
      uberFee,
      pandaGross,
      pandaFee,
      deliveryMeeSuaBig,
      deliveryMeeSuaSmall,
      storeMeeSuaBig,
      storeMeeSuaSmall,
      cashRevenue: cash,
      totalDineIn: dineIn,
      totalTakeout: takeout,
      totalDelivery: deliveryCount,
      totalUber: uberCount,
      totalPanda: pandaCount,
      dailyProductCost: prodCost,
      dailyGrossProfit: gross,
      dailyGrossMargin: margin,
      sortedItems: sorted
    };
  }, [completedOrders, manualRevenues, selectedBookkeepingDate]);

  // 3. Memoized Purchases for Selected Date & Range
  const purchasesForDate = useMemo(() => {
    return purchases.filter(p => p.date === selectedBookkeepingDate);
  }, [purchases, selectedBookkeepingDate]);

  const totalPurchasesCost = useMemo(() => {
    return purchasesForDate.reduce((sum, p) => sum + p.cost, 0);
  }, [purchasesForDate]);

  const purchasesForSelectedRange = useMemo(() => {
    if (variableCostRange === 'day') {
      return purchases.filter(p => p.date === selectedBookkeepingDate);
    }
    if (variableCostRange === 'week') {
      const current = new Date(selectedBookkeepingDate);
      const day = current.getDay();
      const diff = current.getDate() - day + (day === 0 ? -6 : 1);
      const monday = new Date(current.setDate(diff));
      const sunday = new Date(monday);
      sunday.setDate(monday.getDate() + 6);
      const start = monday.toLocaleDateString('sv-SE');
      const end = sunday.toLocaleDateString('sv-SE');
      return purchases.filter(p => p.date >= start && p.date <= end);
    }
    if (variableCostRange === 'month') {
      const monthPrefix = selectedBookkeepingDate.slice(0, 7);
      return purchases.filter(p => p.date.startsWith(monthPrefix));
    }
    return purchases;
  }, [purchases, variableCostRange, selectedBookkeepingDate]);

  const totalPurchasesCostForSelectedRange = useMemo(() => {
    return purchasesForSelectedRange.reduce((sum, p) => sum + p.cost, 0);
  }, [purchasesForSelectedRange]);

  // Selected Year Month (YYYY-MM)
  const selectedYearMonth = selectedBookkeepingDate ? selectedBookkeepingDate.slice(0, 7) : new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(0, 7);

  // 💡 Memoized Operating Expenses (水電瓦斯、大樓管理費、門市雜支)
  const expensesByDate = useMemo(() => {
    const map = {};
    expenses.forEach(e => {
      if (e.date) {
        if (!map[e.date]) map[e.date] = 0;
        map[e.date] += (Number(e.amount) || 0);
      }
    });
    return map;
  }, [expenses]);

  const expensesForSelectedMonth = useMemo(() => {
    return expenses.filter(e => (e.date || '').startsWith(selectedYearMonth));
  }, [expenses, selectedYearMonth]);

  const totalExpensesForSelectedMonth = useMemo(() => {
    return expensesForSelectedMonth.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
  }, [expensesForSelectedMonth]);

  const expensesForSelectedDate = useMemo(() => {
    return expenses.filter(e => e.date === selectedBookkeepingDate);
  }, [expenses, selectedBookkeepingDate]);

  const totalExpensesForSelectedDate = useMemo(() => {
    return expensesForSelectedDate.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
  }, [expensesForSelectedDate]);

  // 4. Memoized Active Fixed Costs
  const { activeFixedCostsForMonth, totalFixedCostsForMonth, dailyFixedCostShare } = useMemo(() => {
    const active = fixedCosts.filter(fc => isFixedCostActiveInMonth(fc, selectedYearMonth));
    const total = active.reduce((sum, fc) => sum + (Number(fc.cost) || 0), 0);
    return {
      activeFixedCostsForMonth: active,
      totalFixedCostsForMonth: total,
      dailyFixedCostShare: Math.round(total / 30)
    };
  }, [fixedCosts, selectedYearMonth]);

  // Estimated net profit
  const estimatedNetProfit = totalRevenue - totalPurchasesCost;
  const isClosedToday = closedDates.includes(selectedBookkeepingDate);

  // 5. Blazing-fast O(N) Memoized Monthly Reports (Eliminates render-loop freezing on keystrokes)
  const monthlyReports = useMemo(() => {
    const ordersByDate = {};
    orders.forEach(o => {
      if (o.status === 'completed' || o.status === 'received') {
        const orderDate = new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
        if (!ordersByDate[orderDate]) ordersByDate[orderDate] = [];
        ordersByDate[orderDate].push(o);
      }
    });

    const purchasesByDate = {};
    purchases.forEach(p => {
      if (p.date) {
        if (!purchasesByDate[p.date]) purchasesByDate[p.date] = 0;
        purchasesByDate[p.date] += (Number(p.cost) || 0);
      }
    });

    const datesSet = new Set(closedDates);
    Object.keys(ordersByDate).forEach(d => datesSet.add(d));
    purchases.forEach(p => { if (p.date) datesSet.add(p.date); });
    expenses.forEach(e => { if (e.date) datesSet.add(e.date); });
    Object.keys(manualRevenues).forEach(d => {
      if (Number(manualRevenues[d]) > 0) datesSet.add(d);
    });

    const days = Array.from(datesSet).sort((a, b) => b.localeCompare(a));

    return days.map(day => {
      const dayOrders = ordersByDate[day] || [];
      const dayManual = Number(manualRevenues[day]) || 0;
      const systemRevenue = dayOrders.reduce((sum, o) => sum + o.total, 0);
      const totalRevenue = systemRevenue + dayManual;
      const variableCosts = purchasesByDate[day] || 0;
      const dayExpenses = expensesByDate[day] || 0;

      const month = day.slice(0, 7);
      const activeFixed = fixedCosts.filter(fc => isFixedCostActiveInMonth(fc, month));
      const totalFixed = activeFixed.reduce((sum, fc) => sum + fc.cost, 0);
      const fixedShare = Math.round(totalFixed / 30);

      return {
        month: day,
        date: day,
        isClosed: closedDates.includes(day),
        orderCount: dayOrders.length,
        systemRevenue,
        manualRev: dayManual,
        revenue: totalRevenue,
        variableCosts,
        expenses: dayExpenses,
        fixedCosts: fixedShare
      };
    }).filter(r => r.revenue > 0 || r.variableCosts > 0 || r.expenses > 0); // 包含所有有營業額或有進貨變動成本支出的天數（確保休市、公休或備料日的進貨成本不漏算）
  }, [orders, purchases, manualRevenues, fixedCosts, closedDates, expenses, expensesByDate]);

  const handleHomeClick = () => {
    const params = new URLSearchParams(window.location.search);
    const demo = params.get('demo');
    if (demo === 'true') {
      onBackToDemo();
    } else {
      window.location.href = '/?bookkeeping=true';
    }
  };

  return (
    <div style={{
      minHeight: '100vh',
      backgroundColor: 'var(--bg-body)',
      color: 'var(--text-main)',
      display: 'flex',
      flexDirection: 'column',
      fontFamily: 'system-ui, -apple-system, sans-serif'
    }}>
      <header style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        padding: '12px 24px',
        backgroundColor: 'var(--bg-card)',
        borderBottom: '1px solid var(--border)',
        boxShadow: 'var(--shadow-sm)'
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span style={{ fontSize: '1.4rem' }}>📊</span>
          <div>
            <h1 style={{ fontSize: '1.1rem', fontWeight: '900', margin: 0 }}>{storeName || '龍城麵線'} 營業記帳與財務系統</h1>
            <p style={{ fontSize: '0.7rem', color: 'var(--text-muted)', margin: 0 }}>財務支出、營業流水與對帳管理面板</p>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
          {/* Global Date Selector */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <span style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>對帳日期:</span>
            <input 
              type="date" 
              value={selectedBookkeepingDate} 
              onChange={(e) => setSelectedBookkeepingDate(e.target.value)}
              style={{
                padding: '4px 8px',
                borderRadius: '6px',
                border: '1px solid var(--border)',
                backgroundColor: 'var(--bg-body)',
                color: 'var(--text-main)',
                fontSize: '0.8rem',
                cursor: 'pointer',
                fontWeight: 'bold'
              }}
            />
          </div>


          {/* LINE 密鑰設定按鈕 (暫時隱藏) */}
          {/* <button 
            onClick={() => setShowLineSettingsModal(true)} 
            style={{
              padding: '6px 12px',
              fontSize: '0.75rem',
              borderRadius: '6px',
              border: '1px solid #06c755',
              backgroundColor: 'rgba(6, 199, 85, 0.05)',
              color: '#06c755',
              cursor: 'pointer',
              fontWeight: 'bold'
            }}
          >
            💬 LINE 密鑰設定
          </button> */}
          <button 
            onClick={onLogout} 
            style={{
              padding: '6px 14px',
              fontSize: '0.75rem',
              borderRadius: '6px',
              border: '1px solid var(--border)',
              backgroundColor: 'var(--bg-body)',
              color: 'var(--primary)',
              cursor: 'pointer',
              fontWeight: 'bold'
            }}
          >
            🚪 登出 / 切換系統
          </button>
        </div>
      </header>

        <main style={{
          flex: 1,
          padding: '24px',
          display: 'flex',
          flexDirection: 'column',
          gap: '24px'
        }}>
          {/* Unlocked Financial Metrics Cards */}
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '16px'
          }}>
            <div style={{ padding: '16px', backgroundColor: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: '10px', boxShadow: 'var(--shadow-sm)' }}>
              <h5 style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '8px' }}>📈 財務管道統計</h5>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.85rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>💵 現金實收:</span>
                  <strong style={{ marginLeft: 'auto' }}>NT$ {cashRevenue}</strong>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>💳 線上已付:</span>
                  <strong style={{ marginLeft: 'auto' }}>NT$ {onlineRevenue}</strong>
                </div>
                <div style={{ borderTop: '1px dotted var(--border)', paddingTop: '4px', marginTop: '2px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', color: '#0284c7', fontWeight: 'bold' }}>
                    <span>🛵 外送實收總計:</span>
                    <strong style={{ marginLeft: 'auto' }}>NT$ {deliveryRevenue}</strong>
                  </div>
                  {deliveryRevenue > 0 ? (
                    <>
                      {(uberFee > 0 || pandaFee > 0) && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem', color: 'var(--text-muted)', paddingLeft: '4px' }}>
                          <span>原價 NT$ {uberGross + pandaGross}</span>
                          <span>(平台抽成 -NT$ {uberFee + pandaFee})</span>
                        </div>
                      )}
                      {uberRevenue > 0 && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: '#059669', paddingLeft: '8px' }}>
                          <span>• 🛵 Uber Eats:</span>
                          <span>NT$ {uberRevenue} {uberFee > 0 ? `(原 $${uberGross}, 抽 -$${uberFee})` : ''}</span>
                        </div>
                      )}
                      {pandaRevenue > 0 && (
                        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: '#D70F64', paddingLeft: '8px' }}>
                          <span>• 🐼 foodpanda:</span>
                          <span>NT$ {pandaRevenue} {pandaFee > 0 ? `(原 $${pandaGross}, 抽 -$${pandaFee})` : ''}</span>
                        </div>
                      )}
                    </>
                  ) : (
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', paddingLeft: '4px' }}>
                      • 當日暫無外送訂單
                    </div>
                  )}
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px dashed var(--border)', paddingTop: '6px', marginTop: '4px' }}>
                  <span>當日營業額:</span>
                  <strong style={{ marginLeft: 'auto', color: 'var(--primary)' }}>NT$ {totalRevenue}</strong>
                </div>
              </div>
            </div>

            <div style={{ padding: '16px', backgroundColor: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: '10px', boxShadow: 'var(--shadow-sm)' }}>
              <h5 style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '8px' }}>🛍️ 點餐管道比例</h5>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.85rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>🍽️ 內用就座:</span>
                  <strong style={{ marginLeft: 'auto' }}>{totalDineIn} 筆 ({completedOrders.length ? Math.round(totalDineIn/completedOrders.length*100) : 0}%)</strong>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>🛍️ 現場外帶:</span>
                  <strong style={{ marginLeft: 'auto' }}>{totalTakeout} 筆 ({completedOrders.length ? Math.round(totalTakeout/completedOrders.length*100) : 0}%)</strong>
                </div>
                {totalDelivery > 0 && (
                  <div style={{ borderTop: '1px dotted var(--border)', paddingTop: '4px', marginTop: '2px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: '#0284c7', fontWeight: 'bold' }}>
                      <span>🛵 外送訂單:</span>
                      <strong style={{ marginLeft: 'auto' }}>{totalDelivery} 筆 ({completedOrders.length ? Math.round(totalDelivery/completedOrders.length*100) : 0}%)</strong>
                    </div>
                    {totalUber > 0 && (
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: '#059669', paddingLeft: '8px' }}>
                        <span>• 🛵 Uber Eats:</span>
                        <span>{totalUber} 筆</span>
                      </div>
                    )}
                    {totalPanda > 0 && (
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: '#D70F64', paddingLeft: '8px' }}>
                        <span>• 🐼 foodpanda:</span>
                        <span>{totalPanda} 筆</span>
                      </div>
                    )}
                  </div>
                )}
                {(deliveryMeeSuaBig + deliveryMeeSuaSmall + storeMeeSuaBig + storeMeeSuaSmall) > 0 && (
                  <div style={{ borderTop: '1px dotted var(--border)', paddingTop: '4px', marginTop: '2px', fontSize: '0.75rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-main)', fontWeight: 'bold' }}>
                      <span>🍜 麵線大小碗分佈:</span>
                      <span>大 {storeMeeSuaBig + deliveryMeeSuaBig} / 小 {storeMeeSuaSmall + deliveryMeeSuaSmall} 碗</span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-muted)', fontSize: '0.7rem', paddingLeft: '6px' }}>
                      <span>門市: 大 {storeMeeSuaBig} / 小 {storeMeeSuaSmall}</span>
                      <span>外送: 大 {deliveryMeeSuaBig} / 小 {deliveryMeeSuaSmall}</span>
                    </div>
                  </div>
                )}
                <div style={{ display: 'flex', justifyContent: 'space-between', borderTop: '1px dashed var(--border)', paddingTop: '6px', marginTop: '4px' }}>
                  <span>結案總訂單:</span>
                  <strong style={{ marginLeft: 'auto' }}>{completedOrders.length} 筆</strong>
                </div>
              </div>
            </div>

            <div style={{ padding: '16px', backgroundColor: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: '10px', boxShadow: 'var(--shadow-sm)' }}>
              <h5 style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '8px' }}>🔥 當日銷售排行</h5>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.75rem', maxHeight: '130px', overflowY: 'auto' }}>
                {sortedItems.length === 0 ? (
                  <span style={{ color: 'var(--text-muted)' }}>暫無銷售數據</span>
                ) : (
                  sortedItems.map(([name, qty]) => (
                    <div key={name} style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span>{name}:</span>
                      <strong style={{ marginLeft: 'auto' }}>{qty} 份</strong>
                    </div>
                  ))
                )}
              </div>
            </div>

            <div style={{ padding: '16px', backgroundColor: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: '10px', boxShadow: 'var(--shadow-sm)' }}>
              <h5 style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '8px' }}>💰 當日營業額與毛利試算</h5>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.85rem' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>📈 當日營業額:</span>
                  <strong style={{ marginLeft: 'auto', color: 'var(--primary)' }}>NT$ {totalRevenue}</strong>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span>🥩 餐點食材成本:</span>
                  <strong style={{ marginLeft: 'auto', color: '#ef4444' }}>-NT$ {dailyProductCost}</strong>
                </div>
                <div style={{ 
                  display: 'flex', 
                  justifyContent: 'space-between', 
                  borderTop: '1px dashed var(--border)', 
                  paddingTop: '6px', 
                  marginTop: '4px',
                  color: dailyGrossProfit >= 0 ? '#16a34a' : '#dc2626'
                }}>
                  <span>🥗 預估營業毛利:</span>
                  <strong style={{ marginLeft: 'auto', fontSize: '1rem', fontWeight: '800' }}>
                    NT$ {dailyGrossProfit} <span style={{ fontSize: '0.75rem', fontWeight: 'normal' }}>({dailyGrossMargin.toFixed(1)}%)</span>
                  </strong>
                </div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px', textAlign: 'right' }}>
                  * 進貨採購與固定成本統一於月報表中結算
                </div>
              </div>
            </div>
          </div>

          {/* Sub-view navigation tabs */}
          <div style={{ display: 'flex', borderBottom: '2px solid var(--border)', gap: '8px', overflowX: 'auto', flexWrap: 'wrap' }}>
            <button 
              onClick={() => setActiveTab('sales')} 
              style={{
                padding: '10px 20px',
                fontSize: '0.85rem',
                fontWeight: 'bold',
                border: 'none',
                borderBottom: activeTab === 'sales' ? '3px solid var(--primary)' : '3px solid transparent',
                backgroundColor: 'transparent',
                color: activeTab === 'sales' ? 'var(--primary)' : 'var(--text-muted)',
                cursor: 'pointer'
              }}
            >
              📋 當日交易流水
            </button>
            <button 
              onClick={() => setActiveTab('variable')} 
              style={{
                padding: '10px 20px',
                fontSize: '0.85rem',
                fontWeight: 'bold',
                border: 'none',
                borderBottom: activeTab === 'variable' ? '3px solid var(--primary)' : '3px solid transparent',
                backgroundColor: 'transparent',
                color: activeTab === 'variable' ? 'var(--primary)' : 'var(--text-muted)',
                cursor: 'pointer'
              }}
            >
              🛒 變動成本 (進貨採購)
            </button>
            <button 
              onClick={() => setActiveTab('cost_analysis')} 
              style={{
                padding: '10px 20px',
                fontSize: '0.85rem',
                fontWeight: 'bold',
                border: 'none',
                borderBottom: activeTab === 'cost_analysis' ? '3px solid #10b981' : '3px solid transparent',
                backgroundColor: activeTab === 'cost_analysis' ? 'rgba(16, 185, 129, 0.08)' : 'transparent',
                color: activeTab === 'cost_analysis' ? '#10b981' : 'var(--text-muted)',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                borderRadius: '6px 6px 0 0'
              }}
            >
              📊 食材成本與銷量分析
            </button>
            <button 
              onClick={() => setActiveTab('expenses')} 
              style={{
                padding: '10px 20px',
                fontSize: '0.85rem',
                fontWeight: 'bold',
                border: 'none',
                borderBottom: activeTab === 'expenses' ? '3px solid #6366f1' : '3px solid transparent',
                backgroundColor: 'transparent',
                color: activeTab === 'expenses' ? '#6366f1' : 'var(--text-muted)',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '6px'
              }}
            >
              💡 營運費用 (水電/瓦斯/管理費)
            </button>
            <button 
              onClick={() => setActiveTab('fixed')} 
              style={{
                padding: '10px 20px',
                fontSize: '0.85rem',
                fontWeight: 'bold',
                border: 'none',
                borderBottom: activeTab === 'fixed' ? '3px solid var(--primary)' : '3px solid transparent',
                backgroundColor: 'transparent',
                color: activeTab === 'fixed' ? 'var(--primary)' : 'var(--text-muted)',
                cursor: 'pointer'
              }}
            >
              🏢 固定成本 (月租折舊)
            </button>
            <button 
              onClick={() => setActiveTab('monthly')} 
              style={{
                padding: '10px 20px',
                fontSize: '0.85rem',
                fontWeight: 'bold',
                border: 'none',
                borderBottom: activeTab === 'monthly' ? '3px solid var(--primary)' : '3px solid transparent',
                backgroundColor: 'transparent',
                color: activeTab === 'monthly' ? 'var(--primary)' : 'var(--text-muted)',
                cursor: 'pointer'
              }}
            >
              📅 按月財務報表
            </button>
            <button 
              onClick={() => setActiveTab('inventory')} 
              style={{
                padding: '10px 20px',
                fontSize: '0.85rem',
                fontWeight: 'bold',
                border: 'none',
                borderBottom: activeTab === 'inventory' ? '3px solid var(--primary)' : '3px solid transparent',
                backgroundColor: 'transparent',
                color: activeTab === 'inventory' ? 'var(--primary)' : 'var(--text-muted)',
                cursor: 'pointer'
              }}
            >
              📦 倉儲物料庫存
            </button>
            <button 
              onClick={() => setActiveTab('supply')} 
              style={{
                padding: '10px 20px',
                fontSize: '0.85rem',
                fontWeight: 'bold',
                border: 'none',
                borderBottom: activeTab === 'supply' ? '3px solid var(--primary)' : '3px solid transparent',
                backgroundColor: 'transparent',
                color: activeTab === 'supply' ? 'var(--primary)' : 'var(--text-muted)',
                cursor: 'pointer'
              }}
            >
              🌿 前台佐料與沽清管理
            </button>
          </div>

          {/* TAB CONTENTS */}
          <div style={{ backgroundColor: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: '10px', padding: '20px', boxShadow: 'var(--shadow-sm)' }}>
            
            {/* 1. SALES TAB */}
            {activeTab === 'sales' && (
              <div>
                {/* Daily Cash Audit Quick Status Card */}
                {(() => {
                  const selectedAudit = cashAudits.find(a => a.date === selectedBookkeepingDate);
                  // Live difference calculation against live cashRevenue to ensure 100% match with top cards
                  const liveSysCash = cashRevenue;
                  const liveDiff = selectedAudit ? (selectedAudit.netActualCash - liveSysCash) : null;

                  return (
                    <div style={{
                      padding: '12px 16px',
                      borderRadius: '8px',
                      backgroundColor: selectedAudit ? (liveDiff === 0 ? 'rgba(16, 185, 129, 0.08)' : (liveDiff > 0 ? 'rgba(59, 130, 246, 0.08)' : 'rgba(239, 68, 68, 0.08)')) : 'rgba(234, 88, 12, 0.08)',
                      border: selectedAudit ? (liveDiff === 0 ? '1px solid #10b981' : (liveDiff > 0 ? '1px solid #3b82f6' : '1px solid #ef4444')) : '1px dashed #ea580c',
                      marginBottom: '16px',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: '10px'
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.85rem' }}>
                        <span>💰</span>
                        <strong style={{ color: 'var(--text-main)' }}>當日實收現金盤點：</strong>
                        {selectedAudit ? (
                          <span>
                            實收 <strong style={{ color: '#059669' }}>NT$ {selectedAudit.netActualCash.toLocaleString()}</strong> / 系統現金 <strong style={{ color: 'var(--primary)' }}>NT$ {liveSysCash.toLocaleString()}</strong>
                            <span style={{
                              marginLeft: '8px',
                              padding: '2px 6px',
                              borderRadius: '4px',
                              fontWeight: 'bold',
                              fontSize: '0.75rem',
                              backgroundColor: liveDiff === 0 ? '#10b981' : (liveDiff > 0 ? '#2563eb' : '#ef4444'),
                              color: 'white'
                            }}>
                              {liveDiff === 0 ? '✓ 帳實相符' : (liveDiff > 0 ? `+NT$ ${liveDiff.toLocaleString()} (溢收)` : `-NT$ ${Math.abs(liveDiff).toLocaleString()} (短少)`)}
                            </span>
                          </span>
                        ) : (
                          <span style={{ color: '#ea580c', fontWeight: 'bold' }}>
                            ⚠️ 該日尚未輸入實收現金盤點 (系統現金營收: NT$ {liveSysCash.toLocaleString()})
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => handleOpenCashAuditModal(selectedBookkeepingDate)}
                        style={{
                          padding: '5px 12px',
                          fontSize: '0.78rem',
                          borderRadius: '6px',
                          border: selectedAudit ? '1px solid var(--border)' : 'none',
                          backgroundColor: selectedAudit ? 'var(--bg-card)' : '#10b981',
                          color: selectedAudit ? 'var(--text-main)' : 'white',
                          boxShadow: selectedAudit ? 'none' : '0 2px 4px rgba(16, 185, 129, 0.3)',
                          cursor: 'pointer',
                          fontWeight: 'bold'
                        }}
                      >
                        {selectedAudit ? '✏️ 重新盤點' : '💵 立即盤點該日現金'}
                      </button>
                    </div>
                  );
                })()}

                {/* 🍲 Daily Batch Pot Cooking Tracker Card */}
                {(() => {
                  const currentYM = selectedBookkeepingDate ? selectedBookkeepingDate.slice(0, 7) : getTodayLocalDate().slice(0, 7);
                  const tmpls = batchYieldTemplates && batchYieldTemplates.length > 0 ? batchYieldTemplates : defaultBatchTemplates;
                  
                  return (
                    <div style={{
                      padding: '14px 16px',
                      borderRadius: '8px',
                      backgroundColor: 'rgba(139, 92, 246, 0.05)',
                      border: '1px solid rgba(139, 92, 246, 0.25)',
                      marginBottom: '16px'
                    }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          <span style={{ fontSize: '1.1rem' }}>🍲</span>
                          <strong style={{ fontSize: '0.9rem', color: '#7c3aed' }}>
                            當日物料製作量登記 (煮鍋數)
                          </strong>
                          <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                            對帳日期：{selectedBookkeepingDate}
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                          {dailyPotSavedFeedback && (
                            <span style={{ fontSize: '0.78rem', color: '#10b981', fontWeight: 'bold' }}>
                              ✓ 本日製作量已儲存同步
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setBatchLogMonth(currentYM);
                              setBatchLogTemplateId(tmpls[0]?.id || 'mee-sua');
                              setBatchLogTab('daily');
                              setBatchLogEntryDate(selectedBookkeepingDate || getTodayLocalDate());
                              const existingDaily = monthlyBatchLogs[currentYM]?.daily?.[selectedBookkeepingDate]?.[tmpls[0]?.id || 'mee-sua'];
                              setBatchLogEntryCount(existingDaily !== undefined ? String(existingDaily) : '');
                              setBatchLogEntryCost(String(monthlyBatchLogs[currentYM]?.daily?.[selectedBookkeepingDate]?.[(tmpls[0]?.id || 'mee-sua') + '_cost'] || tmpls[0]?.batchCost || '350'));
                              setBatchLogEntryNotes(monthlyBatchLogs[currentYM]?.daily?.[selectedBookkeepingDate]?.[(tmpls[0]?.id || 'mee-sua') + '_notes'] || '');
                              setShowBatchLogModal(true);
                            }}
                            style={{
                              padding: '5px 12px',
                              fontSize: '0.78rem',
                              borderRadius: '6px',
                              border: '1px solid #8b5cf6',
                              backgroundColor: 'var(--bg-card)',
                              color: '#7c3aed',
                              cursor: 'pointer',
                              fontWeight: 'bold',
                              display: 'flex',
                              alignItems: 'center',
                              gap: '4px'
                            }}
                          >
                            <span>📅 當月每日明細表與管理</span>
                          </button>
                        </div>
                      </div>

                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {tmpls.map(tmpl => {
                          const todayPots = Number(monthlyBatchLogs[currentYM]?.daily?.[selectedBookkeepingDate]?.[tmpl.id]) || 0;
                          const monthPots = getBatchPotsForMonth(currentYM, tmpl.id);
                          const monthDays = getBatchDailyDaysCount(currentYM, tmpl.id);
                          const currentCost = Number(monthlyBatchLogs[currentYM]?.daily?.[selectedBookkeepingDate]?.[tmpl.id + '_cost']) || tmpl.batchCost || 350;
                          const currentNotes = monthlyBatchLogs[currentYM]?.daily?.[selectedBookkeepingDate]?.[tmpl.id + '_notes'] || '';

                          return (
                            <div key={tmpl.id} style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              backgroundColor: 'var(--bg-card)',
                              padding: '8px 12px',
                              borderRadius: '6px',
                              border: '1px solid var(--border)',
                              flexWrap: 'wrap',
                              gap: '10px'
                            }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                                <span style={{ fontWeight: 'bold', fontSize: '0.85rem', color: 'var(--text-main)' }}>
                                  {tmpl.name}
                                </span>
                                <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                                  (本月已累計: <strong style={{ color: '#8b5cf6' }}>{monthPots}</strong> {tmpl.batchUnit}，共登記 {monthDays} 天)
                                </span>
                              </div>

                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>本日製作:</span>
                                <div style={{ display: 'inline-flex', alignItems: 'center', border: '1px solid #8b5cf6', borderRadius: '6px', overflow: 'hidden' }}>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const next = Math.max(0, Math.round((todayPots - 0.5) * 10) / 10);
                                      handleSaveDailyBatchLog(selectedBookkeepingDate, tmpl.id, next, currentCost, currentNotes);
                                      setDailyPotSavedFeedback(true);
                                      setTimeout(() => setDailyPotSavedFeedback(false), 2000);
                                    }}
                                    style={{
                                      padding: '4px 10px',
                                      backgroundColor: 'var(--bg-body)',
                                      border: 'none',
                                      borderRight: '1px solid #8b5cf6',
                                      color: 'var(--text-main)',
                                      cursor: 'pointer',
                                      fontWeight: 'bold',
                                      fontSize: '0.9rem'
                                    }}
                                    title="減少半鍋 (-0.5)"
                                  >
                                    -
                                  </button>
                                  <input
                                    type="number"
                                    min="0"
                                    step="0.5"
                                    value={todayPots === 0 ? '' : todayPots}
                                    placeholder="0"
                                    onChange={(e) => {
                                      const val = e.target.value === '' ? 0 : parseFloat(e.target.value);
                                      handleSaveDailyBatchLog(selectedBookkeepingDate, tmpl.id, val, currentCost, currentNotes);
                                      setDailyPotSavedFeedback(true);
                                      setTimeout(() => setDailyPotSavedFeedback(false), 2000);
                                    }}
                                    style={{
                                      width: '52px',
                                      textAlign: 'center',
                                      padding: '4px 0',
                                      border: 'none',
                                      backgroundColor: 'var(--bg-card)',
                                      color: todayPots > 0 ? '#7c3aed' : 'var(--text-muted)',
                                      fontWeight: 'bold',
                                      fontSize: '0.95rem'
                                    }}
                                  />
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const next = Math.round((todayPots + 0.5) * 10) / 10;
                                      handleSaveDailyBatchLog(selectedBookkeepingDate, tmpl.id, next, currentCost, currentNotes);
                                      setDailyPotSavedFeedback(true);
                                      setTimeout(() => setDailyPotSavedFeedback(false), 2000);
                                    }}
                                    style={{
                                      padding: '4px 10px',
                                      backgroundColor: '#8b5cf6',
                                      border: 'none',
                                      borderLeft: '1px solid #8b5cf6',
                                      color: 'white',
                                      cursor: 'pointer',
                                      fontWeight: 'bold',
                                      fontSize: '0.9rem'
                                    }}
                                    title="增加半鍋 (+0.5)"
                                  >
                                    +
                                  </button>
                                </div>
                                <span style={{ fontSize: '0.82rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                                  {tmpl.batchUnit}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '8px' }}>
                  {/* View Mode Toggle: Active vs Deleted */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <button
                      type="button"
                      onClick={() => setSalesViewMode('active')}
                      style={{
                        padding: '6px 14px',
                        borderRadius: '6px',
                        border: salesViewMode === 'active' ? '2px solid var(--primary)' : '1px solid var(--border)',
                        backgroundColor: salesViewMode === 'active' ? 'var(--primary)' : 'var(--bg-card)',
                        color: salesViewMode === 'active' ? 'white' : 'var(--text-main)',
                        fontWeight: 'bold',
                        fontSize: '0.85rem',
                        cursor: 'pointer',
                        transition: 'all 0.15s'
                      }}
                    >
                      📋 有效營業帳目 ({completedOrders.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setSalesViewMode('deleted')}
                      style={{
                        padding: '6px 14px',
                        borderRadius: '6px',
                        border: salesViewMode === 'deleted' ? '2px solid #ef4444' : '1px solid var(--border)',
                        backgroundColor: salesViewMode === 'deleted' ? '#ef4444' : 'var(--bg-card)',
                        color: salesViewMode === 'deleted' ? 'white' : 'var(--text-main)',
                        fontWeight: 'bold',
                        fontSize: '0.85rem',
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '6px',
                        transition: 'all 0.15s'
                      }}
                    >
                      🗑️ 已作廢/已刪除訂單
                      {deletedOrders.length > 0 && (
                        <span style={{
                          backgroundColor: salesViewMode === 'deleted' ? 'white' : '#ef4444',
                          color: salesViewMode === 'deleted' ? '#ef4444' : 'white',
                          borderRadius: '10px',
                          padding: '1px 6px',
                          fontSize: '0.72rem',
                          fontWeight: '900'
                        }}>
                          {deletedOrders.length}
                        </span>
                      )}
                    </button>
                  </div>

                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                    {salesViewMode === 'deleted' ? (
                      <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.78rem', color: 'var(--text-muted)', cursor: 'pointer', backgroundColor: 'var(--bg-body)', padding: '4px 8px', borderRadius: '4px', border: '1px solid var(--border)' }}>
                        <input
                          type="checkbox"
                          checked={showAllHistoryDeleted}
                          onChange={(e) => setShowAllHistoryDeleted(e.target.checked)}
                        />
                        顯示所有日期的歷史作廢訂單
                      </label>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={handleExportCSV}
                          title="匯出當日營業流水為 CSV 試算表"
                          style={{
                            padding: '6px 12px',
                            fontSize: '0.75rem',
                            borderRadius: '6px',
                            border: '1px solid var(--border)',
                            color: 'var(--text-main)',
                            backgroundColor: 'var(--bg-card)',
                            cursor: 'pointer',
                            fontWeight: 'bold',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '4px'
                          }}
                        >
                          📥 匯出當日對帳 CSV
                        </button>
                        {receiptConfig.enableDailyClosingPrint !== false && (
                          <button
                            type="button"
                            onClick={handlePrintDailyClosingReport}
                            title="列印該日之熱感應日結對帳小票"
                            style={{
                              padding: '6px 12px',
                              fontSize: '0.75rem',
                              borderRadius: '6px',
                              border: '1px solid #3b82f6',
                              color: '#2563eb',
                              backgroundColor: 'rgba(59, 130, 246, 0.08)',
                              cursor: 'pointer',
                              fontWeight: 'bold',
                              display: 'flex',
                              alignItems: 'center',
                              gap: '4px'
                            }}
                          >
                            🖨️ 列印日結對帳小票
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>

                <div style={{ overflowX: 'auto' }}>
                  {salesViewMode === 'active' ? (
                    /* Active Orders Table */
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                      <thead>
                        <tr style={{ backgroundColor: 'var(--bg-input)', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                          <th style={{ padding: '10px 12px' }}>時間</th>
                          <th style={{ padding: '10px 12px' }}>流水號</th>
                          <th style={{ padding: '10px 12px' }}>類型</th>
                          <th style={{ padding: '10px 12px' }}>顧客/桌號</th>
                          <th style={{ padding: '10px 12px' }}>實收金額</th>
                          <th style={{ padding: '10px 12px' }}>付款方式</th>
                          <th style={{ padding: '10px 12px' }}>明細/備註</th>
                          <th style={{ padding: '10px 12px', textAlign: 'center' }}>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {completedOrders.length === 0 ? (
                          <tr>
                            <td colSpan="8" style={{ padding: '30px', textAlign: 'center', color: 'var(--text-muted)' }}>該日無已結交易流水記錄</td>
                          </tr>
                        ) : (
                          completedOrders.map(order => (
                            <tr key={order.id} style={{ borderBottom: '1px solid var(--border)' }}>
                              <td style={{ padding: '10px 12px' }}>{order.time}</td>
                              <td style={{ padding: '10px 12px', fontWeight: 'bold', color: 'var(--primary)' }}>{order.serialNum || order.id.slice(-6)}</td>
                              <td style={{ padding: '10px 12px' }}>
                                {order.type === 'uber' || order.type === 'ubereats' || order.paymentMethod === 'ubereats' || String(order.serialNum || '').startsWith('U-') ? (
                                  <span style={{ color: '#06C167', fontWeight: 'bold' }}>🛵 外送 (Uber)</span>
                                ) : order.type === 'foodpanda' || order.type === 'panda' || order.paymentMethod === 'foodpanda' || String(order.serialNum || '').startsWith('P-') ? (
                                  <span style={{ color: '#D70F64', fontWeight: 'bold' }}>🐼 外送 (熊貓)</span>
                                ) : order.type === 'delivery' || String(order.serialNum || '').startsWith('D-') ? (
                                  <span style={{ color: '#0284c7', fontWeight: 'bold' }}>🛵 外送</span>
                                ) : order.type === 'dine-in' ? (
                                  '🍽️ 內用'
                                ) : (
                                  '🥡 現場外帶'
                                )}
                              </td>
                              <td style={{ padding: '10px 12px' }}>{order.customerName}</td>
                              <td style={{ padding: '10px 12px', fontWeight: 'bold' }}>NT$ {order.total}</td>
                              <td style={{ padding: '10px 12px' }}>
                                {order.type === 'uber' || order.paymentMethod === 'ubereats' || String(order.serialNum || '').startsWith('U-') ? (
                                  <span style={{ color: '#06C167', fontWeight: 'bold' }}>🛵 Uber結清</span>
                                ) : order.type === 'foodpanda' || order.paymentMethod === 'foodpanda' || String(order.serialNum || '').startsWith('P-') ? (
                                  <span style={{ color: '#D70F64', fontWeight: 'bold' }}>🐼 熊貓結清</span>
                                ) : (order.paymentMethod === 'online' || order.paymentMethod === 'linepay' || order.paymentMethod === 'jkopay') ? (
                                  <span style={{ color: '#3b82f6', fontWeight: 'bold' }}>💳 線上付</span>
                                ) : (
                                  '💵 現金付'
                                )}
                              </td>
                              <td style={{ padding: '10px 12px', fontSize: '0.75rem' }}>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                                  {(!order.items || order.items.length === 0) ? (
                                    <div style={{ color: '#ef4444', fontWeight: 'bold', fontSize: '0.76rem', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                      ⚠️ 無品項明細 (請點右側「✏️ 編輯」補登)
                                    </div>
                                  ) : (
                                  order.items.map((item, idx) => {
                                    let sizeLabel = '';
                                    const specs = Array.isArray(item.specs) ? item.specs : (typeof item.specs === 'string' ? [item.specs] : []);
                                    
                                    const sizeSpec = specs.find(s => {
                                      const str = typeof s === 'object' && s ? (s.value || s.name || '') : String(s);
                                      return str.includes('大碗') || str.includes('小碗');
                                    });
                                    if (sizeSpec) {
                                      const val = typeof sizeSpec === 'object' && sizeSpec ? (sizeSpec.value || sizeSpec.name || '') : String(sizeSpec);
                                      if (val.includes('大碗') || val.includes('大')) sizeLabel = ' (大碗)';
                                      else if (val.includes('小碗') || val.includes('小')) sizeLabel = ' (小碗)';
                                    } else if (item.name.includes('大碗') || item.name.includes('(大)')) {
                                      sizeLabel = '';
                                    }

                                    const addonSpecs = specs.filter(s => {
                                      const str = typeof s === 'object' && s ? (s.value || s.name || '') : String(s);
                                      return str.includes('加料') || str.includes('皮蛋') || str.includes('貢丸') || str.includes('蚵仔') || str.includes('雙腸') || str.includes('豬肚') || str.includes('花枝羹') || str.includes('肉羹');
                                    }).map(s => {
                                      const str = typeof s === 'object' && s ? (s.value || s.name || '') : String(s);
                                      return str.replace(/^加料:\s*/, '').trim();
                                    });

                                    const otherSpecs = specs.filter(s => {
                                      const str = typeof s === 'object' && s ? (s.value || s.name || '') : String(s);
                                      const isSize = str.includes('大碗') || str.includes('小碗') || str.includes('份量');
                                      const isAddon = str.includes('加料') || str.includes('皮蛋') || str.includes('貢丸') || str.includes('蚵仔') || str.includes('雙腸') || str.includes('豬肚') || str.includes('花枝羹') || str.includes('肉羹');
                                      return !isSize && !isAddon;
                                    }).map(s => typeof s === 'object' && s ? (s.value || s.name || '') : String(s));

                                    return (
                                      <div key={idx} style={{ lineHeight: '1.4' }}>
                                        <span style={{ fontWeight: 'bold', color: 'var(--text-main)' }}>
                                          {item.name}{sizeLabel} x {item.quantity}
                                        </span>
                                        {addonSpecs.length > 0 && (
                                          <div style={{ color: '#d97706', fontSize: '0.7rem', paddingLeft: '6px', fontWeight: 'bold' }}>
                                            └ +加料: {addonSpecs.join(', ')}
                                          </div>
                                        )}
                                        {otherSpecs.length > 0 && (
                                          <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem', paddingLeft: '6px' }}>
                                            └ 備註: {otherSpecs.join(', ')}
                                          </div>
                                        )}
                                        {item.note && !otherSpecs.some(s => String(s).includes(item.note)) && (
                                          <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem', paddingLeft: '6px' }}>
                                            └ 備註: {item.note}
                                          </div>
                                        )}
                                      </div>
                                    );
                                  }))}
                                </div>
                                {order.remarks && <div style={{ color: 'var(--primary)', fontStyle: 'italic', marginTop: '3px' }}>※ {order.remarks}</div>}
                                <div style={{ color: '#16a34a', fontWeight: 'bold', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '3px' }}>
                                  👤 經手收銀: {order.cashier || '店長 (Admin)'}
                                </div>
                              </td>
                              <td style={{ padding: '10px 12px', textAlign: 'center', display: 'flex', gap: '6px', justifyContent: 'center' }}>
                                <button 
                                  onClick={() => handleOpenEditBookkeepingOrderModal(order)}
                                  style={{ padding: '4px 8px', fontSize: '0.7rem', border: '1px solid var(--primary)', color: 'var(--primary)', backgroundColor: 'transparent', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
                                >
                                  ✏️ 編輯
                                </button>
                                <button 
                                  onClick={() => handleDeleteBookkeepingOrder(order.id, order.remarks)}
                                  style={{ padding: '4px 8px', fontSize: '0.7rem', border: '1px solid #ef4444', color: '#ef4444', backgroundColor: 'transparent', borderRadius: '4px', cursor: 'pointer' }}
                                >
                                  🗑️ 刪除
                                </button>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  ) : (
                    /* Deleted / Voided Orders Table with Restore feature */
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                      <thead>
                        <tr style={{ backgroundColor: 'rgba(239, 68, 68, 0.08)', borderBottom: '1px solid rgba(239, 68, 68, 0.25)', color: '#dc2626' }}>
                          <th style={{ padding: '10px 12px' }}>下單時間</th>
                          <th style={{ padding: '10px 12px' }}>原流水號</th>
                          <th style={{ padding: '10px 12px' }}>類型</th>
                          <th style={{ padding: '10px 12px' }}>顧客/桌號</th>
                          <th style={{ padding: '10px 12px' }}>原金額</th>
                          <th style={{ padding: '10px 12px' }}>付款方式</th>
                          <th style={{ padding: '10px 12px' }}>點餐明細 / 作廢緣由紀錄</th>
                          <th style={{ padding: '10px 12px', textAlign: 'center' }}>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {deletedOrders.length === 0 ? (
                          <tr>
                            <td colSpan="8" style={{ padding: '30px', textAlign: 'center', color: 'var(--text-muted)' }}>
                              🎉 {showAllHistoryDeleted ? '尚無任何作廢訂單記錄' : `本日 (${selectedBookkeepingDate}) 尚無任何已作廢訂單`}
                            </td>
                          </tr>
                        ) : (
                          deletedOrders.map(order => (
                            <tr key={order.id} style={{ borderBottom: '1px solid var(--border)', backgroundColor: 'rgba(239, 68, 68, 0.02)' }}>
                              <td style={{ padding: '10px 12px', color: 'var(--text-muted)' }}>
                                <div>{order.time}</div>
                                {showAllHistoryDeleted && (
                                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                                    {new Date(order.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' })}
                                  </div>
                                )}
                              </td>
                              <td style={{ padding: '10px 12px', fontWeight: 'bold', color: '#ef4444' }}>
                                {order.serialNum || order.id.slice(-6)}
                                <div style={{ fontSize: '0.68rem', color: '#ef4444', fontWeight: 'bold' }}>[已作廢]</div>
                              </td>
                              <td style={{ padding: '10px 12px' }}>
                                {order.type === 'uber' || order.type === 'ubereats' || order.paymentMethod === 'ubereats' || String(order.serialNum || '').startsWith('U-') ? (
                                  <span style={{ color: '#06C167', fontWeight: 'bold' }}>🛵 外送 (Uber)</span>
                                ) : order.type === 'foodpanda' || order.type === 'panda' || order.paymentMethod === 'foodpanda' || String(order.serialNum || '').startsWith('P-') ? (
                                  <span style={{ color: '#D70F64', fontWeight: 'bold' }}>🐼 外送 (熊貓)</span>
                                ) : order.type === 'delivery' || String(order.serialNum || '').startsWith('D-') ? (
                                  <span style={{ color: '#0284c7', fontWeight: 'bold' }}>🛵 外送</span>
                                ) : order.type === 'dine-in' ? (
                                  '🍽️ 內用'
                                ) : (
                                  '🥡 現場外帶'
                                )}
                              </td>
                              <td style={{ padding: '10px 12px' }}>{order.customerName}</td>
                              <td style={{ padding: '10px 12px', fontWeight: 'bold', textDecoration: 'line-through', color: 'var(--text-muted)' }}>
                                NT$ {order.total}
                              </td>
                              <td style={{ padding: '10px 12px' }}>{order.paymentMethod === 'online' ? '💳 線上付' : '💵 現金付'}</td>
                              <td style={{ padding: '10px 12px', fontSize: '0.75rem' }}>
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', marginBottom: '6px' }}>
                                  {(!order.items || order.items.length === 0) ? (
                                    <span style={{ color: 'var(--text-muted)', fontStyle: 'italic' }}>(無品項明細)</span>
                                  ) : (
                                    order.items.map((item, idx) => (
                                      <div key={idx} style={{ lineHeight: '1.4' }}>
                                        <span style={{ fontWeight: 'bold', color: 'var(--text-main)' }}>
                                          {item.name} x {item.quantity}
                                        </span>
                                      </div>
                                    ))
                                  )}
                                </div>
                                <div style={{
                                  backgroundColor: 'rgba(239, 68, 68, 0.08)',
                                  border: '1px solid rgba(239, 68, 68, 0.2)',
                                  borderRadius: '4px',
                                  padding: '4px 8px',
                                  color: '#b91c1c',
                                  fontSize: '0.72rem',
                                  fontWeight: 'bold'
                                }}>
                                  📌 作廢歷程: {order.remarks || '未填寫原因'}
                                </div>
                                <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem', marginTop: '2px' }}>
                                  👤 經手人員: {order.cashier || '店長 (Admin)'}
                                </div>
                              </td>
                              <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                                <button
                                  type="button"
                                  onClick={() => handleRestoreBookkeepingOrder(order)}
                                  style={{
                                    padding: '6px 12px',
                                    fontSize: '0.78rem',
                                    borderRadius: '6px',
                                    border: '1px solid #10b981',
                                    backgroundColor: 'rgba(16, 185, 129, 0.1)',
                                    color: '#059669',
                                    fontWeight: 'bold',
                                    cursor: 'pointer',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px',
                                    whiteSpace: 'nowrap',
                                    boxShadow: '0 1px 3px rgba(16, 185, 129, 0.2)'
                                  }}
                                  title="將此筆作廢訂單復原回營業帳目，並同步回 POS 系統"
                                >
                                  ♻️ 復原訂單
                                </button>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            )}

            {/* 2. VARIABLE COSTS (PURCHASES) */}
            {activeTab === 'variable' && (
              <div>
                <h4 style={{ fontSize: '0.9rem', fontWeight: 'bold', marginBottom: '14px' }}>🛒 變動成本 - 食材與採購支出流水帳</h4>
                
                {/* Add Purchase Form */}
                <form onSubmit={handleAddPurchase} style={{
                  backgroundColor: 'var(--bg-body)',
                  border: '1px solid var(--border)',
                  borderRadius: '6px',
                  padding: '16px',
                  marginBottom: '20px',
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '12px',
                  alignItems: 'flex-end'
                }}>
                  <div style={{ flex: '1 1 130px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>支出日期</label>
                    <input 
                      type="date" 
                      required
                      value={purchaseDate}
                      onChange={(e) => setPurchaseDate(e.target.value)}
                      style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                    />
                  </div>

                  <div style={{ flex: '1 1 150px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>進貨廠商</label>
                    <select 
                      value={selectedVendorId} 
                      onChange={(e) => {
                        const val = e.target.value;
                        if (val === 'manage-vendors') {
                          setShowVendorModal(true);
                        } else {
                          setSelectedVendorId(val);
                          setSelectedVendorItemIndex('0');
                        }
                      }}
                      style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', height: '33px', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', fontWeight: 'bold' }}
                    >
                      {vendors.map(v => (
                        <option key={v.id} value={v.id}>🏢 {v.name}</option>
                      ))}
                      <option value="manage-vendors">⚙️ 管理/新增廠商...</option>
                    </select>
                  </div>

                  <div style={{ flex: '1 1 180px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>進貨品項</label>
                    <div style={{ display: 'flex', gap: '4px', width: '100%' }}>
                      <select 
                        value={selectedVendorItemIndex} 
                        onChange={(e) => {
                          const val = e.target.value;
                          setSelectedVendorItemIndex(val);
                          if (val === 'custom') {
                            setPurchaseItemName(customItemName);
                          }
                        }}
                        style={{ flex: 1, padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', height: '33px', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                      >
                        {selectedVendorId && selectedVendorId !== 'manage-vendors' && 
                          (vendors.find(v => v.id === selectedVendorId)?.items || []).map((item, idx) => (
                            <option key={idx} value={String(idx)}>{item.name}</option>
                          ))
                        }
                        <option value="custom">✏️ 其他品項 (手動輸入)</option>
                      </select>
                      {selectedVendorItemIndex === 'custom' && (
                        <input 
                          type="text" 
                          placeholder="手動輸入品項" 
                          required
                          value={customItemName}
                          onChange={(e) => {
                            setCustomItemName(e.target.value);
                            setPurchaseItemName(e.target.value);
                          }}
                          style={{ flex: 1, padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                        />
                      )}
                    </div>
                  </div>

                  <div style={{ flex: '1 1 120px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>數量 / 重量</label>
                    <input 
                      list="qty-options"
                      type="text" 
                      placeholder="例如: 10斤" 
                      required
                      value={purchaseQty}
                      onChange={(e) => setPurchaseQty(e.target.value)}
                      style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                    />
                    <datalist id="qty-options">
                      <option value="5斤" />
                      <option value="10斤" />
                      <option value="50斤" />
                    </datalist>
                  </div>

                  <div style={{ flex: '1 1 100px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>支出金額 (NT$)</label>
                    <input 
                      type="number" 
                      placeholder="金額" 
                      required
                      min="0"
                      value={purchaseCost}
                      onChange={(e) => setPurchaseCost(e.target.value)}
                      style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                    />
                  </div>

                  <div style={{ flex: '1 1 120px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>付款狀態</label>
                    <select 
                      value={purchaseStatus} 
                      onChange={(e) => setPurchaseStatus(e.target.value)}
                      style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', height: '33px', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                    >
                      <option value="unpaid">🔴 賒帳 / 未付款 (預設)</option>
                      <option value="paid">🟢 已付款結清</option>
                    </select>
                  </div>

                  {/* ⭐ Vendor Rating & Customizable Tags Section */}
                  <div style={{ width: '100%', padding: '12px', borderRadius: '8px', backgroundColor: 'var(--bg-card)', border: '1px solid var(--border)', marginTop: '6px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                          ⭐ 供應商進貨品質評分：
                        </span>
                        <div style={{ display: 'flex', gap: '4px' }}>
                          {[1, 2, 3, 4, 5].map(star => (
                            <button
                              key={star}
                              type="button"
                              onClick={() => setPurchaseRating(star)}
                              style={{
                                background: 'none',
                                border: 'none',
                                fontSize: '1.3rem',
                                cursor: 'pointer',
                                padding: '0 2px',
                                color: star <= purchaseRating ? '#f59e0b' : '#64748b',
                                transition: 'transform 0.1s ease'
                              }}
                              title={`${star} 星評分`}
                            >
                              ★
                            </button>
                          ))}
                          <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#f59e0b', marginLeft: '6px' }}>
                            {purchaseRating} 星 ({purchaseRating >= 4.5 ? '極佳' : (purchaseRating >= 3 ? '良好' : '需注意')})
                          </span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => setShowTagManagerModal(true)}
                        style={{
                          padding: '4px 10px',
                          fontSize: '0.75rem',
                          borderRadius: '6px',
                          border: '1px solid var(--border)',
                          backgroundColor: 'var(--bg-body)',
                          color: 'var(--text-muted)',
                          cursor: 'pointer',
                          fontWeight: 'bold',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '4px'
                        }}
                      >
                        ⚙️ 自訂/管理評鑑標籤
                      </button>
                    </div>

                    {/* Clickable Tag Selector */}
                    <div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '6px' }}>
                        點選品質與服務標籤 (可複選)：
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                        {vendorEvalTags.map(tag => {
                          const isSelected = purchaseSelectedTags.includes(tag.name);
                          return (
                            <button
                              key={tag.id || tag.name}
                              type="button"
                              onClick={() => {
                                if (isSelected) {
                                  setPurchaseSelectedTags(purchaseSelectedTags.filter(t => t !== tag.name));
                                } else {
                                  setPurchaseSelectedTags([...purchaseSelectedTags, tag.name]);
                                }
                              }}
                              style={{
                                padding: '4px 10px',
                                fontSize: '0.78rem',
                                borderRadius: '16px',
                                border: isSelected ? (tag.isGood ? '1px solid #16a34a' : '1px solid #dc2626') : '1px solid var(--border)',
                                backgroundColor: isSelected ? (tag.isGood ? 'rgba(22, 163, 74, 0.15)' : 'rgba(220, 38, 38, 0.15)') : 'var(--bg-body)',
                                color: isSelected ? (tag.isGood ? '#16a34a' : '#dc2626') : 'var(--text-main)',
                                cursor: 'pointer',
                                fontWeight: isSelected ? '900' : 'normal',
                                display: 'flex',
                                alignItems: 'center',
                                gap: '4px'
                              }}
                            >
                              {tag.name} {isSelected ? '✓' : ''}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Quality / Waste Note */}
                    <div>
                      <input
                        type="text"
                        value={purchaseQualityNote}
                        onChange={(e) => setPurchaseQualityNote(e.target.value)}
                        placeholder="📝 品質/甜度/損耗備註 (例: 甜度15度、無黑點，或 底部輕微壓傷損耗5%)"
                        style={{
                          width: '100%',
                          padding: '8px 12px',
                          fontSize: '0.8rem',
                          borderRadius: '6px',
                          border: '1px solid var(--border)',
                          backgroundColor: 'var(--bg-body)',
                          color: 'var(--text-main)'
                        }}
                      />
                    </div>
                  </div>

                  <button type="submit" style={{ padding: '10px 20px', fontSize: '0.9rem', borderRadius: '6px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: '900', cursor: 'pointer', whiteSpace: 'nowrap', boxShadow: '0 2px 6px rgba(234, 88, 12, 0.3)', width: '100%', marginTop: '4px' }}>
                    ➕ 登錄進貨與評鑑紀錄
                  </button>
                </form>


                {/* 🏆 Vendor Scorecard & Rating Overview (供應商評鑑排行榜與品質看板) */}
                <div style={{
                  backgroundColor: 'var(--bg-body)',
                  border: '1px solid var(--border)',
                  borderRadius: '10px',
                  padding: '16px',
                  marginBottom: '20px'
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                    <div style={{ fontSize: '0.9rem', fontWeight: 'bold', color: 'var(--primary)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                      🏆 供應商評鑑排行榜與品質績效看板 ({vendors.length} 家廠商)
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowVendorScorecard(!showVendorScorecard)}
                      style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: '0.8rem', cursor: 'pointer', fontWeight: 'bold' }}
                    >
                      {showVendorScorecard ? '收起看板 ▴' : '展開看板 ▾'}
                    </button>
                  </div>

                  {showVendorScorecard && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '12px' }}>
                      {vendors.map(v => {
                        const vendorPurchases = purchases.filter(p => p.vendor === v.name);
                        const ratedPurchases = vendorPurchases.filter(p => p.rating > 0);
                        const totalSpent = vendorPurchases.reduce((sum, p) => sum + (Number(p.cost) || 0), 0);
                        const avgRating = ratedPurchases.length > 0
                          ? (ratedPurchases.reduce((sum, p) => sum + p.rating, 0) / ratedPurchases.length).toFixed(1)
                          : '5.0';
                        const avgNum = parseFloat(avgRating);

                        // Tag count
                        const tagMap = {};
                        vendorPurchases.forEach(p => {
                          const tList = Array.isArray(p.tags) ? p.tags : (typeof p.tags === 'string' ? JSON.parse(p.tags || '[]') : []);
                          tList.forEach(t => { tagMap[t] = (tagMap[t] || 0) + 1; });
                        });

                        const tierBadge = avgNum >= 4.5
                          ? { label: '🏆 金牌優質', bg: 'rgba(22, 163, 74, 0.15)', color: '#16a34a' }
                          : (avgNum >= 3.5
                            ? { label: '🟢 穩定配合', bg: 'rgba(59, 130, 246, 0.15)', color: '#2563eb' }
                            : { label: '⚠️ 待觀察/常有損耗', bg: 'rgba(220, 38, 38, 0.15)', color: '#dc2626' });

                        return (
                          <div key={v.id} style={{
                            backgroundColor: 'var(--bg-card)',
                            border: '1px solid var(--border)',
                            borderRadius: '8px',
                            padding: '12px 14px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '8px'
                          }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <strong style={{ fontSize: '0.95rem', color: 'var(--text-main)' }}>{v.name}</strong>
                              <span style={{
                                padding: '2px 6px',
                                borderRadius: '4px',
                                fontSize: '0.7rem',
                                fontWeight: '900',
                                backgroundColor: tierBadge.bg,
                                color: tierBadge.color
                              }}>
                                {tierBadge.label}
                              </span>
                            </div>

                            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8rem' }}>
                              <span>
                                平均評分：<strong style={{ color: '#f59e0b', fontSize: '0.95rem' }}>★ {avgRating}</strong> ({ratedPurchases.length} 筆評鑑)
                              </span>
                              <span style={{ color: 'var(--text-muted)' }}>
                                累計進貨：<strong>NT$ {totalSpent.toLocaleString()}</strong> ({vendorPurchases.length} 次)
                              </span>
                            </div>

                            {/* Tag Badges Cloud */}
                            {Object.keys(tagMap).length > 0 ? (
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '2px' }}>
                                {Object.entries(tagMap).map(([tagName, count]) => (
                                  <span key={tagName} style={{
                                    padding: '2px 6px',
                                    borderRadius: '10px',
                                    fontSize: '0.7rem',
                                    backgroundColor: 'var(--bg-body)',
                                    border: '1px solid var(--border)',
                                    color: 'var(--text-muted)'
                                  }}>
                                    {tagName} <strong style={{ color: 'var(--primary)' }}>x{count}</strong>
                                  </span>
                                ))}
                              </div>
                            ) : (
                              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>暫無標籤紀錄</div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Purchase List Table */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '0.8rem', fontWeight: 'bold' }}>📅 檢視區間:</span>
                    <select 
                      value={variableCostRange}
                      onChange={(e) => setVariableCostRange(e.target.value)}
                      style={{ padding: '6px 12px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                    >
                      <option value="day">單日紀錄</option>
                      <option value="week">當週紀錄 (週一至週日)</option>
                      <option value="month">當月紀錄</option>
                      <option value="all">全部紀錄</option>
                    </select>
                  </div>
                  <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--primary)' }}>
                    區間支出總計: NT$ {totalPurchasesCostForSelectedRange}
                  </span>
                </div>

                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                    <thead>
                      <tr style={{ backgroundColor: 'var(--bg-input)', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                        <th style={{ padding: '10px 12px' }}>進貨日期</th>
                        <th style={{ padding: '10px 12px' }}>進貨廠商</th>
                        <th style={{ padding: '10px 12px' }}>品項</th>
                        <th style={{ padding: '10px 12px' }}>數量/重量</th>
                        <th style={{ padding: '10px 12px' }}>金額</th>
                        <th style={{ padding: '10px 12px' }}>品質評鑑與標籤</th>
                        <th style={{ padding: '10px 12px' }}>付款狀態</th>
                        <th style={{ padding: '10px 12px', textAlign: 'center' }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {purchasesForSelectedRange.length === 0 ? (
                        <tr>
                          <td colSpan="7" style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)' }}>此區間無變動進貨支出紀錄</td>
                        </tr>
                      ) : (
                        purchasesForSelectedRange.map(p => (
                          <tr key={p.id} style={{ borderBottom: '1px solid var(--border)' }}>
                            <td style={{ padding: '10px 12px' }}>{p.date}</td>
                            <td style={{ padding: '10px 12px' }}>{p.vendor}</td>
                            <td style={{ padding: '10px 12px', fontWeight: 'bold' }}>{p.itemName}</td>
                            <td style={{ padding: '10px 12px' }}>{p.quantity}</td>
                            <td style={{ padding: '10px 12px', fontWeight: 'bold', color: '#ef4444' }}>NT$ {p.cost}</td>
                            <td style={{ padding: '10px 12px' }}>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                                {p.rating ? (
                                  <span style={{ color: '#f59e0b', fontWeight: 'bold', fontSize: '0.8rem' }}>
                                    {'★'.repeat(p.rating)}{'☆'.repeat(Math.max(0, 5 - p.rating))}
                                  </span>
                                ) : null}
                                {(() => {
                                  const tagList = Array.isArray(p.tags) ? p.tags : (typeof p.tags === 'string' ? JSON.parse(p.tags || '[]') : []);
                                  return tagList.length > 0 ? (
                                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px' }}>
                                      {tagList.map((t, idx) => (
                                        <span key={idx} style={{ fontSize: '0.68rem', padding: '1px 5px', borderRadius: '4px', backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                                          {t}
                                        </span>
                                      ))}
                                    </div>
                                  ) : null;
                                })()}
                                {(p.qualityNote || p.quality_note) && (
                                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                                    📝 {p.qualityNote || p.quality_note}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td style={{ padding: '10px 12px' }}>
                              <button
                                type="button"
                                onClick={() => handleTogglePurchaseStatus(p.id, p.status)}
                                title="點擊可直接切換付款狀態 (未付款 ↔ 已付款)"
                                style={{
                                  padding: '3px 10px',
                                  borderRadius: '16px',
                                  fontSize: '0.72rem',
                                  fontWeight: 'bold',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '5px',
                                  cursor: 'pointer',
                                  transition: 'all 0.2s ease',
                                  border: p.status === 'paid' ? '1px solid #16a34a' : '1px solid #ef4444',
                                  backgroundColor: p.status === 'paid' ? 'rgba(34,197,94,0.12)' : 'rgba(239,68,68,0.12)',
                                  color: p.status === 'paid' ? '#16a34a' : '#ef4444'
                                }}
                              >
                                <span>{p.status === 'paid' ? '🟢 已付款' : '🔴 未付款'}</span>
                                <span style={{ fontSize: '0.65rem', opacity: 0.8, textDecoration: 'underline' }}>✎ 切換</span>
                              </button>
                            </td>
                            <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                              <div style={{ display: 'flex', gap: '6px', justifyContent: 'center' }}>
                                <button 
                                  onClick={() => handleOpenEditPurchase(p)}
                                  style={{ padding: '4px 8px', fontSize: '0.7rem', border: '1px solid #3b82f6', color: '#3b82f6', backgroundColor: 'transparent', borderRadius: '4px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                                  title="修改日期、金額或進貨資訊"
                                >
                                  ✏️ 編輯
                                </button>
                                <button 
                                  onClick={() => handleDeletePurchase(p.id)}
                                  style={{ padding: '4px 8px', fontSize: '0.7rem', border: '1px solid #ef4444', color: '#ef4444', backgroundColor: 'transparent', borderRadius: '4px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                                >
                                  🗑️ 刪除
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

                        {/* 2.5 OPERATING EXPENSES TAB (水電瓦斯、大樓管理費、門市雜支) */}
            {activeTab === 'expenses' && (() => {
              const currentMonthPrefix = selectedYearMonth;
              const filteredExpenses = expenses.filter(exp => {
                if (expenseRangeType === 'thisMonth' && !(exp.date || '').startsWith(currentMonthPrefix)) return false;
                if (expenseRangeType === 'today' && exp.date !== selectedBookkeepingDate) return false;
                if (expenseFilterCategory !== 'all' && exp.category !== expenseFilterCategory) return false;
                return true;
              });

              // Subtotal calculations
              const utilitiesTotal = expenses.filter(e => (e.date || '').startsWith(currentMonthPrefix) && (e.category === '水電瓦斯' || e.name?.includes('電') || e.name?.includes('水') || e.name?.includes('瓦斯'))).reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
              const managementTotal = expenses.filter(e => (e.date || '').startsWith(currentMonthPrefix) && (e.category === '大樓管理費' || e.name?.includes('管理費'))).reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
              const pendingExpenses = expenses.filter(e => e.status === 'pending');
              const pendingTotal = pendingExpenses.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);

              return (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '14px', flexWrap: 'wrap', gap: '10px' }}>
                    <div>
                      <h4 style={{ fontSize: '1rem', fontWeight: 'bold', margin: '0 0 4px 0', display: 'flex', alignItems: 'center', gap: '8px' }}>
                        💡 門市營運費用支出管理 - 水電瓦斯、大樓管理費與各項雜支
                      </h4>
                      <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', margin: 0 }}>
                        登記門市各項非食材類之固定或變動營運開銷（大樓管理費、公用事業水電瓦斯、垃圾清潔等），自動併入每月損益報表核算真實營業淨利。
                      </p>
                    </div>

                    {/* KPI Summary Cards */}
                    <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                      <div style={{ padding: '8px 14px', backgroundColor: 'var(--bg-body)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                        <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>🗓️ 本月費用總計</div>
                        <div style={{ fontSize: '1.15rem', fontWeight: '900', color: '#6366f1' }}>
                          NT$ {totalExpensesForSelectedMonth.toLocaleString()}
                        </div>
                      </div>
                      <div style={{ padding: '8px 14px', backgroundColor: 'var(--bg-body)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                        <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>⚡ 水電瓦斯小計</div>
                        <div style={{ fontSize: '1.15rem', fontWeight: '900', color: '#ea580c' }}>
                          NT$ {utilitiesTotal.toLocaleString()}
                        </div>
                      </div>
                      <div style={{ padding: '8px 14px', backgroundColor: 'var(--bg-body)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                        <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>🏢 管理費小計</div>
                        <div style={{ fontSize: '1.15rem', fontWeight: '900', color: '#0ea5e9' }}>
                          NT$ {managementTotal.toLocaleString()}
                        </div>
                      </div>
                      {pendingTotal > 0 && (
                        <div style={{ padding: '8px 14px', backgroundColor: '#fff1f2', borderRadius: '8px', border: '1px solid #fecdd3' }}>
                          <div style={{ fontSize: '0.7rem', color: '#e11d48', fontWeight: 'bold' }}>⏳ 待付款帳單 ({pendingExpenses.length}筆)</div>
                          <div style={{ fontSize: '1.15rem', fontWeight: '900', color: '#e11d48' }}>
                            NT$ {pendingTotal.toLocaleString()}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* ⚡ Quick Fill Template Buttons */}
                  <div style={{
                    backgroundColor: 'rgba(99, 102, 241, 0.05)',
                    border: '1px solid rgba(99, 102, 241, 0.2)',
                    borderRadius: '8px',
                    padding: '10px 14px',
                    marginBottom: '16px'
                  }}>
                    <div style={{ fontSize: '0.75rem', fontWeight: 'bold', color: '#6366f1', marginBottom: '8px' }}>
                      ⚡ 常用費用快捷填入 (點擊自動帶入項目名稱與類別):
                    </div>
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      {quickExpenseTemplates.map((tmpl, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => {
                            setExpCategory(tmpl.category);
                            setExpName(tmpl.name);
                            if (tmpl.name.includes('瓦斯')) {
                              setExpPaymentMethod('現金');
                            } else if (tmpl.name.includes('電費') || tmpl.name.includes('水費') || tmpl.name.includes('管理費')) {
                              setExpPaymentMethod('銀行轉帳');
                            }
                          }}
                          style={{
                            padding: '4px 10px',
                            fontSize: '0.75rem',
                            borderRadius: '6px',
                            border: '1px solid var(--border)',
                            backgroundColor: expName === tmpl.name ? '#6366f1' : 'var(--bg-card)',
                            color: expName === tmpl.name ? 'white' : 'var(--text-main)',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '4px',
                            fontWeight: 'bold',
                            transition: 'all 0.15s ease'
                          }}
                        >
                          <span>{tmpl.icon}</span>
                          <span>{tmpl.name}</span>
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 📝 Add / Edit Expense Form */}
                  <form id="expense-form" onSubmit={handleAddExpense} style={{
                    backgroundColor: 'var(--bg-body)',
                    border: editingExpenseId ? '2px solid #6366f1' : '1px solid var(--border)',
                    borderRadius: '8px',
                    padding: '16px',
                    marginBottom: '20px',
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '12px',
                    alignItems: 'flex-end',
                    boxShadow: editingExpenseId ? '0 4px 12px rgba(99, 102, 241, 0.15)' : 'none'
                  }}>
                    <div style={{ flex: '1 1 130px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>支出日期 *</label>
                      <input 
                        type="date" 
                        required
                        value={expDate}
                        onChange={(e) => setExpDate(e.target.value)}
                        style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', height: '33px' }}
                      />
                    </div>

                    <div style={{ flex: '1 1 120px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>費用類別 *</label>
                      <select
                        value={expCategory}
                        onChange={(e) => setExpCategory(e.target.value)}
                        style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', height: '33px', fontWeight: 'bold' }}
                      >
                        {defaultExpenseCategories.map(cat => (
                          <option key={cat.id} value={cat.name}>{cat.icon} {cat.name}</option>
                        ))}
                      </select>
                    </div>

                    <div style={{ flex: '2 1 200px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>費用項目名稱說明 *</label>
                      <input 
                        type="text" 
                        placeholder="例: 大樓管理費、7-8月電費、叫瓦斯3桶" 
                        required
                        value={expName}
                        onChange={(e) => setExpName(e.target.value)}
                        style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', height: '33px' }}
                      />
                    </div>

                    <div style={{ flex: '1 1 110px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>支出金額 (NT$) *</label>
                      <input 
                        type="number" 
                        placeholder="金額" 
                        required
                        min="1"
                        value={expAmount}
                        onChange={(e) => setExpAmount(e.target.value)}
                        style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', height: '33px', fontWeight: 'bold' }}
                      />
                    </div>

                    <div style={{ flex: '1 1 110px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>支付方式</label>
                      <select
                        value={expPaymentMethod}
                        onChange={(e) => setExpPaymentMethod(e.target.value)}
                        style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', height: '33px' }}
                      >
                        <option value="現金">💵 現金支付</option>
                        <option value="銀行轉帳">🏦 銀行轉帳/匯款</option>
                        <option value="帳戶自動扣繳">⚡ 帳戶自動扣繳</option>
                        <option value="信用卡">💳 信用卡刷卡</option>
                        <option value="電子支付">📱 電子支付/LINE Pay</option>
                      </select>
                    </div>

                    <div style={{ flex: '1 1 90px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>付款狀態</label>
                      <select
                        value={expStatus}
                        onChange={(e) => setExpStatus(e.target.value)}
                        style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', height: '33px', fontWeight: 'bold' }}
                      >
                        <option value="paid">🟢 已付款</option>
                        <option value="pending">⏳ 待付款</option>
                      </select>
                    </div>

                    <div style={{ flex: '2 1 180px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>備註說明 (選填)</label>
                      <input 
                        type="text" 
                        placeholder="例: 發票號碼、度數或分攤說明" 
                        value={expNote}
                        onChange={(e) => setExpNote(e.target.value)}
                        style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', height: '33px' }}
                      />
                    </div>

                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button 
                        type="submit" 
                        style={{ 
                          padding: '8px 18px', 
                          fontSize: '0.8rem', 
                          borderRadius: '6px', 
                          border: 'none', 
                          backgroundColor: '#6366f1', 
                          color: 'white', 
                          fontWeight: 'bold', 
                          height: '33px', 
                          cursor: 'pointer', 
                          whiteSpace: 'nowrap',
                          boxShadow: '0 2px 6px rgba(99, 102, 241, 0.3)'
                        }}
                      >
                        {editingExpenseId ? '💾 儲存修改' : '➕ 登錄費用'}
                      </button>
                      {editingExpenseId && (
                        <button 
                          type="button" 
                          onClick={handleCancelEditExpense}
                          style={{ padding: '8px 14px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-main)', height: '33px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                        >
                          ❌ 取消
                        </button>
                      )}
                    </div>
                  </form>

                  {/* 🔍 Filters & Table Header */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '10px' }}>
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>範圍篩選：</span>
                      {[
                        { id: 'all', label: `全部歷程 (${expenses.length})` },
                        { id: 'thisMonth', label: `🗓️ 本月 (${expenses.filter(e => (e.date || '').startsWith(currentMonthPrefix)).length})` },
                        { id: 'today', label: `📅 本日 (${expenses.filter(e => e.date === selectedBookkeepingDate).length})` }
                      ].map(tab => (
                        <button
                          key={tab.id}
                          type="button"
                          onClick={() => setExpenseRangeType(tab.id)}
                          style={{
                            padding: '4px 10px',
                            fontSize: '0.75rem',
                            borderRadius: '6px',
                            border: expenseRangeType === tab.id ? '1px solid #6366f1' : '1px solid var(--border)',
                            backgroundColor: expenseRangeType === tab.id ? '#6366f1' : 'var(--bg-card)',
                            color: expenseRangeType === tab.id ? 'white' : 'var(--text-main)',
                            fontWeight: 'bold',
                            cursor: 'pointer'
                          }}
                        >
                          {tab.label}
                        </button>
                      ))}

                      {/* Category Filter */}
                      <select
                        value={expenseFilterCategory}
                        onChange={(e) => setExpenseFilterCategory(e.target.value)}
                        style={{
                          padding: '4px 8px',
                          fontSize: '0.75rem',
                          borderRadius: '6px',
                          border: '1px solid var(--border)',
                          backgroundColor: 'var(--bg-card)',
                          color: 'var(--text-main)',
                          marginLeft: '6px'
                        }}
                      >
                        <option value="all">📂 所有費用類別</option>
                        {defaultExpenseCategories.map(cat => (
                          <option key={cat.id} value={cat.name}>{cat.icon} {cat.name}</option>
                        ))}
                      </select>
                    </div>

                    <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                      共 <strong>{filteredExpenses.length}</strong> 筆支出 · 篩選總額: <strong style={{ color: '#ef4444', fontSize: '0.9rem' }}>NT$ {filteredExpenses.reduce((sum, e) => sum + (Number(e.amount) || 0), 0).toLocaleString()}</strong>
                    </div>
                  </div>

                  {/* 📋 Expenses Table */}
                  <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: '8px' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                      <thead>
                        <tr style={{ backgroundColor: 'var(--bg-input)', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                          <th style={{ padding: '10px 12px' }}>支出日期</th>
                          <th style={{ padding: '10px 12px' }}>類別</th>
                          <th style={{ padding: '10px 12px' }}>項目名稱說明</th>
                          <th style={{ padding: '10px 12px' }}>支出金額</th>
                          <th style={{ padding: '10px 12px' }}>支付方式</th>
                          <th style={{ padding: '10px 12px' }}>付款狀態</th>
                          <th style={{ padding: '10px 12px' }}>備註說明</th>
                          <th style={{ padding: '10px 12px', textAlign: 'center' }}>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredExpenses.length === 0 ? (
                          <tr>
                            <td colSpan="8" style={{ padding: '24px', textAlign: 'center', color: 'var(--text-muted)' }}>
                              目前無符合條件的營運費用支出紀錄
                            </td>
                          </tr>
                        ) : (
                          filteredExpenses.map(item => (
                            <tr key={item.id} style={{ borderBottom: '1px solid var(--border)' }}>
                              <td style={{ padding: '10px 12px', fontFamily: 'monospace', fontWeight: 'bold' }}>{item.date}</td>
                              <td style={{ padding: '10px 12px' }}>
                                <span style={{
                                  padding: '2px 8px',
                                  borderRadius: '6px',
                                  fontSize: '0.72rem',
                                  fontWeight: 'bold',
                                  backgroundColor: item.category === '水電瓦斯' ? 'rgba(234, 88, 12, 0.1)' : (item.category === '大樓管理費' ? 'rgba(14, 165, 233, 0.1)' : 'rgba(99, 102, 241, 0.1)'),
                                  color: item.category === '水電瓦斯' ? '#ea580c' : (item.category === '大樓管理費' ? '#0ea5e9' : '#6366f1')
                                }}>
                                  {item.category || '營運雜支'}
                                </span>
                              </td>
                              <td style={{ padding: '10px 12px', fontWeight: 'bold', color: 'var(--text-main)' }}>{item.name}</td>
                              <td style={{ padding: '10px 12px', fontWeight: '900', color: '#ef4444', fontSize: '0.9rem' }}>
                                NT$ {Number(item.amount).toLocaleString()}
                              </td>
                              <td style={{ padding: '10px 12px', color: 'var(--text-muted)' }}>{item.paymentMethod || '現金'}</td>
                              <td style={{ padding: '10px 12px' }}>
                                <button
                                  type="button"
                                  onClick={() => handleToggleExpenseStatus(item)}
                                  style={{
                                    padding: '2px 8px',
                                    borderRadius: '12px',
                                    fontSize: '0.7rem',
                                    fontWeight: 'bold',
                                    border: 'none',
                                    cursor: 'pointer',
                                    backgroundColor: item.status === 'paid' ? '#dcfce7' : '#fee2e2',
                                    color: item.status === 'paid' ? '#15803d' : '#b91c1c'
                                  }}
                                  title="點擊切換付款狀態"
                                >
                                  {item.status === 'paid' ? '✔ 已付款' : '⏳ 待付款'}
                                </button>
                              </td>
                              <td style={{ padding: '10px 12px', color: 'var(--text-muted)', fontSize: '0.75rem' }}>{item.note || '—'}</td>
                              <td style={{ padding: '10px 12px', textAlign: 'center', display: 'flex', gap: '6px', justifyContent: 'center' }}>
                                <button 
                                  onClick={() => handleEditExpense(item)}
                                  style={{ padding: '4px 8px', fontSize: '0.7rem', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
                                >
                                  ✏️ 編輯
                                </button>
                                <button 
                                  onClick={() => handleDeleteExpense(item.id)}
                                  style={{ padding: '4px 8px', fontSize: '0.7rem', border: '1px solid #ef4444', color: '#ef4444', backgroundColor: 'transparent', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
                                >
                                  🗑️ 刪除
                                </button>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              );
            })()}

            {/* 3. FIXED COSTS TAB */}
            {activeTab === 'fixed' && (
              <div>
                <h4 style={{ fontSize: '0.9rem', fontWeight: 'bold', marginBottom: '14px' }}>🏢 固定成本 - 店面租金與固定開銷維護</h4>
                
                {/* Add Fixed Cost Form */}
                <form id="fixed-cost-form" onSubmit={handleAddFixedCost} style={{
                  backgroundColor: 'var(--bg-body)',
                  border: '1px solid var(--border)',
                  borderRadius: '6px',
                  padding: '16px',
                  marginBottom: '20px',
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '12px',
                  alignItems: 'flex-end'
                }}>
                  <div style={{ flex: '1 1 180px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>固定項目名稱</label>
                    <input 
                      type="text" 
                      placeholder="例如: 店面月租金、員工固定底薪" 
                      required
                      value={fcName}
                      onChange={(e) => setFcName(e.target.value)}
                      style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                    />
                  </div>

                  <div style={{ flex: '1 1 120px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>每月固定額度 (NT$)</label>
                    <input 
                      type="number" 
                      placeholder="金額" 
                      required
                      min="0"
                      value={fcCost}
                      onChange={(e) => setFcCost(e.target.value)}
                      style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                    />
                  </div>

                  <div style={{ flex: '1 1 150px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>開始生效日 (選填)</label>
                    <input 
                      type="date" 
                      value={fcStart}
                      onChange={(e) => setFcStart(e.target.value)}
                      title="留空代表不限開始日（歷史月份皆計入）；填寫後僅自該月份起計入"
                      style={{ padding: '5px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', height: '33px' }}
                    />
                  </div>

                  <div style={{ flex: '1 1 150px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                    <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>有效到期期限</label>
                    <input 
                      type="date" 
                      required
                      value={fcExpiry}
                      onChange={(e) => setFcExpiry(e.target.value)}
                      style={{ padding: '5px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', height: '33px' }}
                    />
                  </div>

                  <div style={{ display: 'flex', gap: '8px' }}>
                    <button type="submit" style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '4px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', height: '33px', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                      {editingFixedCostId ? '💾 儲存修改' : '➕ 登錄項目'}
                    </button>
                    {editingFixedCostId && (
                      <button 
                        type="button" 
                        onClick={handleCancelEditFixedCost}
                        style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-main)', height: '33px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                      >
                        ❌ 取消
                      </button>
                    )}
                  </div>
                </form>

                {/* Fixed Costs List */}
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                    <thead>
                      <tr style={{ backgroundColor: 'var(--bg-input)', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                        <th style={{ padding: '10px 12px' }}>項目</th>
                        <th style={{ padding: '10px 12px' }}>每月固定支出</th>
                        <th style={{ padding: '10px 12px' }}>折合每日攤銷 (30天)</th>
                        <th style={{ padding: '10px 12px' }}>開始生效日</th>
                        <th style={{ padding: '10px 12px' }}>有效期限截止日</th>
                        <th style={{ padding: '10px 12px' }}>狀態</th>
                        <th style={{ padding: '10px 12px', textAlign: 'center' }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {fixedCosts.length === 0 ? (
                        <tr>
                          <td colSpan="7" style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)' }}>目前無登錄的固定成本項目</td>
                        </tr>
                      ) : (
                        fixedCosts.map(fc => {
                          const startYM = fc.startDate ? fc.startDate.slice(0, 7) : '';
                          const expiryYM = fc.expiryDate ? fc.expiryDate.slice(0, 7) : '';
                          const isNotStarted = startYM ? selectedYearMonth < startYM : false;
                          const isExpired = expiryYM ? selectedYearMonth > expiryYM : false;
                          const isInactive = isNotStarted || isExpired;
                          return (
                            <tr key={fc.id} style={{ borderBottom: '1px solid var(--border)', opacity: isInactive ? 0.55 : 1 }}>
                              <td style={{ padding: '10px 12px', fontWeight: 'bold' }}>{fc.name}</td>
                              <td style={{ padding: '10px 12px', fontWeight: 'bold', color: '#ef4444' }}>NT$ {fc.cost}</td>
                              <td style={{ padding: '10px 12px', color: 'var(--text-muted)' }}>NT$ {Math.round((Number(fc.cost) || 0) / 30)} / 天</td>
                              <td style={{ padding: '10px 12px', color: fc.startDate ? 'var(--text-main)' : 'var(--text-muted)' }}>{fc.startDate || '不限 (歷史起)'}</td>
                              <td style={{ padding: '10px 12px' }}>{fc.expiryDate || '無'}</td>
                              <td style={{ padding: '10px 12px' }}>
                                <span style={{
                                  padding: '2px 8px',
                                  borderRadius: '12px',
                                  fontSize: '0.7rem',
                                  fontWeight: '600',
                                  backgroundColor: isNotStarted
                                    ? 'rgba(59,130,246,0.12)'
                                    : (isExpired ? 'rgba(239,68,68,0.1)' : 'rgba(34,197,94,0.1)'),
                                  color: isNotStarted
                                    ? '#2563eb'
                                    : (isExpired ? '#ef4444' : '#16a34a')
                                }}>
                                  {isNotStarted ? '尚未生效 (不計入)' : (isExpired ? '已過期 (不計入)' : '生效中')}
                                </span>
                              </td>
                              <td style={{ padding: '10px 12px', textAlign: 'center', display: 'flex', gap: '6px', justifyContent: 'center' }}>
                                <button 
                                  onClick={() => handleEditFixedCostClick(fc)}
                                  style={{ padding: '4px 8px', fontSize: '0.7rem', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', borderRadius: '4px', cursor: 'pointer' }}
                                >
                                  ✏️ 編輯
                                </button>
                                <button 
                                  onClick={() => handleDeleteFixedCost(fc.id)}
                                  style={{ padding: '4px 8px', fontSize: '0.7rem', border: '1px solid #ef4444', color: '#ef4444', backgroundColor: 'transparent', borderRadius: '4px', cursor: 'pointer' }}
                                >
                                  🗑️ 刪除
                                </button>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* 4. MONTHLY FINANCIAL REPORTS */}
            {activeTab === 'monthly' && (() => {
              const range = getReportDateRange();
              const targetReports = monthlyReports.filter(r => r.month >= range.start && r.month <= range.end);
              const availableMonths = Array.from(new Set(monthlyReports.map(r => r.month.slice(0, 7)))).sort((a, b) => b.localeCompare(a));
              
              // Weekday vs Weekend Analytics
              let weekdayRev = 0, weekdayOrdersCount = 0, weekdayDaysCount = 0;
              let weekendRev = 0, weekendOrdersCount = 0, weekendDaysCount = 0;
              const dowStats = [
                { name: '週一', rev: 0, orders: 0, days: 0 },
                { name: '週二', rev: 0, orders: 0, days: 0 },
                { name: '週三', rev: 0, orders: 0, days: 0 },
                { name: '週四', rev: 0, orders: 0, days: 0 },
                { name: '週五', rev: 0, orders: 0, days: 0 },
                { name: '週六', rev: 0, orders: 0, days: 0 },
                { name: '週日', rev: 0, orders: 0, days: 0 }
              ];

              targetReports.forEach(r => {
                const dateObj = new Date(r.month + 'T00:00:00');
                const rawDay = dateObj.getDay(); // 0 is Sunday, 1-6 is Mon-Sat
                const dowIndex = (rawDay + 6) % 7; // Convert 0-6 to Mon=0, Sun=6
                const rev = Number(r.revenue) || 0;
                const ord = Number(r.orderCount) || 0;
                const isActualOpenDay = rev > 0 || ord > 0;

                if (isActualOpenDay) {
                  dowStats[dowIndex].rev += rev;
                  dowStats[dowIndex].orders += ord;
                  dowStats[dowIndex].days += 1; // 僅統計實際有開門營業的天數

                  if (rawDay === 0 || rawDay === 6) {
                    weekendRev += rev;
                    weekendOrdersCount += ord;
                    weekendDaysCount += 1; // 僅統計實際有開門的假日本數
                  } else {
                    weekdayRev += rev;
                    weekdayOrdersCount += ord;
                    weekdayDaysCount += 1; // 僅統計實際有開門的平日天數
                  }
                }
              });

              const weekdayAvgDaily = weekdayDaysCount > 0 ? Math.round(weekdayRev / weekdayDaysCount) : 0;
              const weekdayAvgTicket = weekdayOrdersCount > 0 ? Math.round(weekdayRev / weekdayOrdersCount) : 0;
              const weekendAvgDaily = weekendDaysCount > 0 ? Math.round(weekendRev / weekendDaysCount) : 0;
              const weekendAvgTicket = weekendOrdersCount > 0 ? Math.round(weekendRev / weekendOrdersCount) : 0;

              const totalPeriodRev = weekdayRev + weekendRev;
              const weekdayPercent = totalPeriodRev > 0 ? Math.round((weekdayRev / totalPeriodRev) * 100) : 0;
              const weekendPercent = totalPeriodRev > 0 ? (100 - weekdayPercent) : 0;

              // 🏆 Total Financial Summary for Selected Period (以完整月份金額計算總固定成本)
              let totalSystemRev = 0;
              let totalManualRev = 0;
              let totalPeriodVariable = 0;

              let totalPeriodExpenses = 0;
              targetReports.forEach(r => {
                totalSystemRev += (Number(r.systemRevenue) || 0);
                totalManualRev += (Number(r.manualRev) || 0);
                totalPeriodVariable += (Number(r.variableCosts) || 0);
                totalPeriodExpenses += (Number(r.expenses) || 0);
              });

              // 依所選期間涵蓋之完整月份計算總固定成本 (不採每日零碎攤銷，以完整月份額度結算)
              const uniqueReportMonths = Array.from(new Set(targetReports.map(r => r.month.slice(0, 7))));
              let totalPeriodFixed = 0;
              if (uniqueReportMonths.length > 0) {
                uniqueReportMonths.forEach(m => {
                  const activeFixed = fixedCosts.filter(fc => isFixedCostActiveInMonth(fc, m));
                  totalPeriodFixed += activeFixed.reduce((sum, fc) => sum + (Number(fc.cost) || 0), 0);
                });
              } else {
                const currentYM = selectedYearMonth;
                const activeFixed = fixedCosts.filter(fc => isFixedCostActiveInMonth(fc, currentYM));
                totalPeriodFixed = activeFixed.reduce((sum, fc) => sum + (Number(fc.cost) || 0), 0);
              }

              const totalPeriodCost = totalPeriodFixed + totalPeriodVariable + totalPeriodExpenses;
              const totalPeriodGrossProfit = totalPeriodRev - totalPeriodVariable;
              const totalPeriodNetProfit = totalPeriodRev - totalPeriodCost;
              const isPeriodNetProfit = totalPeriodNetProfit >= 0;
              const netProfitMargin = totalPeriodRev > 0 ? ((totalPeriodNetProfit / totalPeriodRev) * 100).toFixed(1) : '0.0';
              const costRatio = totalPeriodRev > 0 ? ((totalPeriodCost / totalPeriodRev) * 100).toFixed(1) : '0.0';


              return (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '10px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <h4 style={{ fontSize: '0.9rem', fontWeight: 'bold', margin: 0 }}>📅 財務損益分析報表</h4>
                      
                      {/* Range Presets Selector */}
                      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                        {[
                          { key: '30days', label: '⏱️ 近30天' },
                          { key: 'thisMonth', label: '🗓️ 本月' },
                          { key: 'lastMonth', label: '📅 上個月' },
                          { key: '6months', label: '📊 近半年' },
                          { key: '1year', label: '📈 近一年' },
                          { key: 'all', label: '🌐 全部歷史' },
                          { key: 'custom', label: '✏️ 自訂區間' }
                        ].map(preset => (
                          <button
                            key={preset.key}
                            type="button"
                            onClick={() => setReportRangeType(preset.key)}
                            style={{
                              padding: '4px 8px',
                              fontSize: '0.75rem',
                              borderRadius: '6px',
                              border: reportRangeType === preset.key ? '1px solid var(--primary)' : '1px solid var(--border)',
                              backgroundColor: reportRangeType === preset.key ? 'var(--primary)' : 'var(--bg-card)',
                              color: reportRangeType === preset.key ? 'white' : 'var(--text-main)',
                              fontWeight: 'bold',
                              cursor: 'pointer',
                              transition: 'all 0.15s ease'
                            }}
                          >
                            {preset.label}
                          </button>
                        ))}
                        {isLoadingMoreOrders ? (
                          <span style={{ fontSize: '0.72rem', padding: '3px 8px', borderRadius: '6px', backgroundColor: 'rgba(245, 158, 11, 0.15)', color: '#f59e0b', fontWeight: 'bold' }}>
                            ⏳ 正在按需載入更早歷史訂單...
                          </span>
                        ) : !isAllHistoryLoaded && oldestLoadedOrderDate ? (
                          <span style={{ fontSize: '0.72rem', padding: '3px 8px', borderRadius: '6px', backgroundColor: 'rgba(59, 130, 246, 0.12)', color: '#3b82f6', fontWeight: 'bold' }} title="系統預設僅載入最近600筆訂單以節省流量；點選「上個月」或「全部歷史」時才會自動按需補抓舊單">
                            ⚡ 輕量載入：{oldestLoadedOrderDate} ~ 今日 ({orders.length}筆)
                          </span>
                        ) : (
                          <span style={{ fontSize: '0.72rem', padding: '3px 8px', borderRadius: '6px', backgroundColor: 'rgba(16, 185, 129, 0.12)', color: '#10b981', fontWeight: 'bold' }}>
                            ✅ 已載入全期歷史 ({orders.length}筆)
                          </span>
                        )}
                      </div>

                      {/* Custom Date Picker */}
                      {reportRangeType === 'custom' && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '4px', backgroundColor: 'var(--bg-card)', padding: '2px 8px', borderRadius: '6px', border: '1px solid var(--primary)' }}>
                          <input 
                            type="date" 
                            value={reportCustomStartDate} 
                            onChange={(e) => setReportCustomStartDate(e.target.value)} 
                            style={{ padding: '2px 4px', fontSize: '0.75rem', border: 'none', backgroundColor: 'transparent', color: 'var(--text-main)', fontWeight: 'bold', outline: 'none' }}
                          />
                          <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>~</span>
                          <input 
                            type="date" 
                            value={reportCustomEndDate} 
                            onChange={(e) => setReportCustomEndDate(e.target.value)} 
                            style={{ padding: '2px 4px', fontSize: '0.75rem', border: 'none', backgroundColor: 'transparent', color: 'var(--text-main)', fontWeight: 'bold', outline: 'none' }}
                          />
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      <button 
                        onClick={() => {
                          setManualRevDate(getTodayLocalDate());
                          setManualRevAmount('');
                          setShowManualRevModal(true);
                        }}
                        style={{ padding: '6px 12px', fontSize: '0.75rem', borderRadius: '6px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '4px' }}
                      >
                        ✍️ 登錄手動營業額
                      </button>

                      <button 
                        onClick={handleExportMonthlyCSV}
                        style={{ padding: '6px 12px', fontSize: '0.75rem', borderRadius: '6px', border: 'none', backgroundColor: '#10b981', color: 'white', fontWeight: 'bold', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '4px' }}
                      >
                        📊 開啟按月財務與產能分析完整報告
                      </button>

                      <button 
                        type="button"
                        onClick={() => setShowReportConfigModal(true)}
                        style={{ padding: '6px 12px', fontSize: '0.75rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', fontWeight: 'bold', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '4px' }}
                        title="開啟或關閉按月報表內的各項統計卡片與分析模組"
                      >
                        ⚙️ 自訂統計模組
                      </button>
                    </div>
                  </div>

                  {/* Notice banner if any modules are currently hidden */}
                  {Object.values(monthlyReportVisibility).some(v => v === false) && (
                    <div style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      padding: '8px 14px',
                      backgroundColor: 'rgba(59, 130, 246, 0.08)',
                      border: '1px solid rgba(59, 130, 246, 0.25)',
                      borderRadius: '8px',
                      marginBottom: '16px',
                      fontSize: '0.78rem',
                      color: 'var(--text-main)',
                      flexWrap: 'wrap',
                      gap: '8px'
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <span>ℹ️</span>
                        <span>
                          目前已隱藏 <strong>{Object.values(monthlyReportVisibility).filter(v => v === false).length}</strong> 項統計模組，可隨時點右側按鈕恢復或自訂。
                        </span>
                      </div>
                      <div style={{ display: 'flex', gap: '8px' }}>
                        <button
                          type="button"
                          onClick={() => {
                            applyAndSaveMonthlyVisibility({ kpiSummary: true, deliveryPlatforms: true, batchYield: true, specsBreakdown: true, weekdayWeekend: true, dayOfWeek: true, monthlyLedger: true });
                          }}
                          style={{
                            padding: '3px 10px',
                            fontSize: '0.72rem',
                            backgroundColor: '#3b82f6',
                            color: 'white',
                            border: 'none',
                            borderRadius: '4px',
                            cursor: 'pointer',
                            fontWeight: 'bold'
                          }}
                        >
                          ✨ 一鍵全部恢復顯示
                        </button>
                        <button
                          type="button"
                          onClick={() => setShowReportConfigModal(true)}
                          style={{
                            padding: '3px 10px',
                            fontSize: '0.72rem',
                            backgroundColor: 'transparent',
                            color: '#3b82f6',
                            border: '1px solid #3b82f6',
                            borderRadius: '4px',
                            cursor: 'pointer',
                            fontWeight: 'bold'
                          }}
                        >
                          ⚙️ 自訂模組
                        </button>
                      </div>
                    </div>
                  )}

                  {/* 🏆 Executive KPI Summary Cards - Total Estimated Monthly Net Profit & Breakdown */}
                  {monthlyReportVisibility.kpiSummary !== false && (
                  <div style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                    gap: '14px',
                    marginBottom: '20px'
                  }}>
                    {/* 1. 營業總收入 */}
                    <div style={{
                      backgroundColor: 'var(--bg-card)',
                      border: '1px solid var(--border)',
                      borderRadius: '12px',
                      padding: '16px',
                      boxShadow: 'var(--shadow-sm)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px'
                    }}>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>
                        💰 營業總收入 ({targetReports.length} 天)
                      </div>
                      <div style={{ fontSize: '1.35rem', fontWeight: '900', color: '#16a34a' }}>
                        NT$ {totalPeriodRev.toLocaleString()}
                      </div>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                        系統: {totalSystemRev.toLocaleString()} | 人工: {totalManualRev.toLocaleString()}
                      </div>
                    </div>

                    {/* 2. 固定成本支出 */}
                    <div style={{
                      backgroundColor: 'var(--bg-card)',
                      border: '1px solid var(--border)',
                      borderRadius: '12px',
                      padding: '16px',
                      boxShadow: 'var(--shadow-sm)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px'
                    }}>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>
                        🏢 總固定成本支出
                      </div>
                      <div style={{ fontSize: '1.35rem', fontWeight: '900', color: '#ef4444' }}>
                        NT$ {totalPeriodFixed.toLocaleString()}
                      </div>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                        完整月份固定額度 ({uniqueReportMonths.length > 0 ? `${uniqueReportMonths.length} 個月` : '本月'})
                      </div>
                    </div>

                    {/* 3. 進貨變動成本 */}
                    <div style={{
                      backgroundColor: 'var(--bg-card)',
                      border: '1px solid var(--border)',
                      borderRadius: '12px',
                      padding: '16px',
                      boxShadow: 'var(--shadow-sm)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px'
                    }}>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>
                        🛒 總進貨變動成本
                      </div>
                      <div style={{ fontSize: '1.35rem', fontWeight: '900', color: '#ea580c' }}>
                        NT$ {totalPeriodVariable.toLocaleString()}
                      </div>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                        食材物料與採購進貨
                      </div>
                    </div>

                    {/* 3.5. 營運費用支出 (水電瓦斯管理費) */}
                    <div style={{
                      backgroundColor: 'var(--bg-card)',
                      border: '1px solid var(--border)',
                      borderRadius: '12px',
                      padding: '16px',
                      boxShadow: 'var(--shadow-sm)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px'
                    }}>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>
                        💡 總營運費用支出
                      </div>
                      <div style={{ fontSize: '1.35rem', fontWeight: '900', color: '#6366f1' }}>
                        NT$ {totalPeriodExpenses.toLocaleString()}
                      </div>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                        水電瓦斯、管理費與門市雜支
                      </div>
                    </div>

                    {/* 4. 合計總成本 */}
                    <div style={{
                      backgroundColor: 'var(--bg-card)',
                      border: '1px solid var(--border)',
                      borderRadius: '12px',
                      padding: '16px',
                      boxShadow: 'var(--shadow-sm)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px'
                    }}>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>
                        📦 合計營運總成本
                      </div>
                      <div style={{ fontSize: '1.35rem', fontWeight: '900', color: '#dc2626' }}>
                        NT$ {totalPeriodCost.toLocaleString()}
                      </div>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                        佔總營收比重 {costRatio}%
                      </div>
                    </div>

                    {/* 5. 總預估月淨利 (Highlighted Key Card) */}
                    <div style={{
                      backgroundColor: isPeriodNetProfit ? 'rgba(22, 163, 74, 0.08)' : 'rgba(220, 38, 38, 0.08)',
                      border: isPeriodNetProfit ? '2px solid #16a34a' : '2px solid #dc2626',
                      borderRadius: '12px',
                      padding: '16px',
                      boxShadow: isPeriodNetProfit ? '0 0 15px rgba(22, 163, 74, 0.2)' : '0 0 15px rgba(220, 38, 38, 0.2)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '4px'
                    }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ fontSize: '0.8rem', fontWeight: 'bold', color: isPeriodNetProfit ? '#16a34a' : '#dc2626' }}>
                          🏆 總預估月淨利 (累計淨利)
                        </span>
                        <span style={{
                          padding: '2px 6px',
                          borderRadius: '4px',
                          fontSize: '0.7rem',
                          fontWeight: '900',
                          backgroundColor: isPeriodNetProfit ? '#16a34a' : '#dc2626',
                          color: 'white'
                        }}>
                          {isPeriodNetProfit ? '🟢 總體盈餘' : '🔴 總體虧損'}
                        </span>
                      </div>
                      <div style={{ fontSize: '1.5rem', fontWeight: '900', color: isPeriodNetProfit ? '#16a34a' : '#dc2626', marginTop: '2px' }}>
                        {totalPeriodNetProfit >= 0 ? '+' : ''}NT$ {totalPeriodNetProfit.toLocaleString()}
                      </div>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                        淨利率: <strong style={{ color: isPeriodNetProfit ? '#16a34a' : '#dc2626' }}>{netProfitMargin}%</strong> (毛利 NT$ {totalPeriodGrossProfit.toLocaleString()})
                      </div>
                    </div>
                  </div>
                  )}

                  
                  {/* 🍲 大單位物料換算與大小碗產能效益分析 (Batch Yield Analysis) */}
                  {monthlyReportVisibility.batchYield !== false && (
                  <div style={{
                    backgroundColor: 'var(--bg-card)',
                    border: '1px solid var(--border)',
                    borderRadius: '12px',
                    padding: '18px',
                    boxShadow: 'var(--shadow-sm)',
                    marginBottom: '20px'
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', flexWrap: 'wrap', gap: '10px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <span style={{ fontSize: '1.25rem' }}>🍲</span>
                        <div>
                          <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                            大單位物料換算與大小碗產能效益分析 (一鍋/桶能賣幾碗？)
                          </h4>
                          <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                            統計區間內大單位製作量（如一鍋麵線）與 POS 實際售出之大碗/小碗數量對比、每鍋產出率與營收毛利
                          </div>
                        </div>
                      </div>

                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          onClick={() => {
                            const currentYM = reportRangeType === 'thisMonth' ? getTodayLocalDate().slice(0, 7) : (targetReports.length > 0 ? targetReports[0].month.slice(0, 7) : getTodayLocalDate().slice(0, 7));
                            const defaultTmplId = (batchYieldTemplates && batchYieldTemplates[0] ? batchYieldTemplates[0].id : "mee-sua") || 'mee-sua';
                            setBatchLogMonth(currentYM);
                            setBatchLogTemplateId(defaultTmplId);
                            setBatchLogTab('daily');
                            setBatchLogEntryDate(getTodayLocalDate());
                            const existingDaily = monthlyBatchLogs[currentYM]?.daily?.[getTodayLocalDate()]?.[defaultTmplId];
                            setBatchLogEntryCount(existingDaily !== undefined ? String(existingDaily) : '');
                            setBatchLogEntryCost(String(monthlyBatchLogs[currentYM]?.daily?.[getTodayLocalDate()]?.[defaultTmplId + '_cost'] || batchYieldTemplates[0]?.batchCost || '350'));
                            setBatchLogEntryNotes(monthlyBatchLogs[currentYM]?.daily?.[getTodayLocalDate()]?.[defaultTmplId + '_notes'] || '');

                            const existingCount = monthlyBatchLogs[currentYM]?.[defaultTmplId] || '';
                            const existingCost = monthlyBatchLogs[currentYM]?.[defaultTmplId + '_cost'] || batchYieldTemplates[0]?.batchCost || '350';
                            setBatchLogCount(existingCount ? String(existingCount) : '');
                            setBatchLogCost(String(existingCost));
                            setBatchLogNotes(monthlyBatchLogs[currentYM]?.[defaultTmplId + '_notes'] || '');
                            setShowBatchLogModal(true);
                          }}
                          style={{
                            padding: '6px 14px',
                            fontSize: '0.78rem',
                            fontWeight: 'bold',
                            backgroundColor: '#8b5cf6',
                            color: 'white',
                            border: 'none',
                            borderRadius: '6px',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '4px',
                            boxShadow: '0 2px 6px rgba(139, 92, 246, 0.3)'
                          }}
                        >
                          ✍️ 登錄製作量 / 每日鍋數管理
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setEditingBatchTemplate(null);
                            setTmplName('');
                            setTmplUnit('大鍋');
                            setTmplCat('mee-sua');
                            setTmplSmallLabel('小碗');
                            setTmplBigLabel('大碗');
                            setTmplBigWeight('1.35');
                            setTmplExpectedPortions('40');
                            setTmplCost('350');
                            setTmplNote('');
                            setShowBatchTemplateModal(true);
                          }}
                          style={{
                            padding: '6px 12px',
                            fontSize: '0.75rem',
                            fontWeight: 'bold',
                            backgroundColor: 'var(--bg-body)',
                            color: 'var(--text-main)',
                            border: '1px solid var(--border)',
                            borderRadius: '6px',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '4px'
                          }}
                        >
                          ⚙️ 大單位換算模板設定
                        </button>

                        <button
                          type="button"
                          onClick={() => handleToggleMonthlyModule('batchYield', false)}
                          style={{ padding: '4px 8px', fontSize: '0.72rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}
                          title="隱藏此統計模組"
                        >
                          ✕ 隱藏此統計
                        </button>
                      </div>
                    </div>

                    {/* Template Analytics List */}
                    {(batchYieldTemplates || []).map(tmpl => {
                      // 1. Gather all sales of this template category within the target date range
                      const periodOrders = orders.filter(o => {
                        if (o.status !== 'completed' && o.status !== 'received') return false;
                        let dStr = '';
                        if (o.timestamp) {
                          dStr = new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
                        } else if (o.time) {
                          dStr = o.time.slice(0, 10);
                        } else if (o.created_at) {
                          dStr = new Date(o.created_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
                        }
                        return dStr >= range.start && dStr <= range.end;
                      });

                      let bigBowlCount = 0;
                      let smallBowlCount = 0;
                      let otherBowlCount = 0;
                      let templateRevenue = 0;

                      periodOrders.forEach(o => {
                        const itemsArr = Array.isArray(o.items) ? o.items : (o.items?.cart || []);
                        itemsArr.forEach(it => {
                          const isMatch = (it.category === tmpl.category) || 
                                          (tmpl.category === 'mee-sua' && (it.name?.includes('麵線') || it.name?.includes('清麵線') || it.name?.includes('綜合')));
                          if (isMatch) {
                            const qty = Number(it.quantity) || 1;
                            const price = Number(it.totalPrice) || (Number(it.price) * qty) || 0;
                            templateRevenue += price;

                            // Check specs
                            const specStr = String(it.specs || it.spec || '');
                            if (specStr.includes(tmpl.portionSpecs[1]?.label || '大碗') || specStr.includes('大')) {
                              bigBowlCount += qty;
                            } else if (specStr.includes(tmpl.portionSpecs[0]?.label || '小碗') || specStr.includes('小')) {
                              smallBowlCount += qty;
                            } else {
                              // If no size specified, check default or split
                              smallBowlCount += qty;
                            }
                          }
                        });
                      });

                      const totalBowlsSold = bigBowlCount + smallBowlCount + otherBowlCount;

                      // 2. Sum up logged batches for this period
                      const activeReportMonths = Array.from(new Set(targetReports.map(r => r.month.slice(0, 7))));
                      let totalBatchesCooked = 0;
                      let totalBatchCost = 0;
                      let totalLoggedDays = 0;

                      if (activeReportMonths.length > 0) {
                        activeReportMonths.forEach(m => {
                          totalBatchesCooked += getBatchPotsForMonth(m, tmpl.id);
                          totalBatchCost += getBatchCostForMonth(m, tmpl.id, tmpl.batchCost || 0);
                          totalLoggedDays += getBatchDailyDaysCount(m, tmpl.id);
                        });
                      }

                      // Calculations
                      const hasBatchLogs = totalBatchesCooked > 0;
                      const avgBowlsPerBatch = hasBatchLogs ? (totalBowlsSold / totalBatchesCooked).toFixed(1) : 0;
                      const avgBigPerBatch = hasBatchLogs ? (bigBowlCount / totalBatchesCooked).toFixed(1) : 0;
                      const avgSmallPerBatch = hasBatchLogs ? (smallBowlCount / totalBatchesCooked).toFixed(1) : 0;

                      const bigWeight = Number(tmpl.portionSpecs[1]?.weight) || 1.35;
                      const equivStandardPortions = (smallBowlCount * 1.0) + (bigBowlCount * bigWeight);
                      const avgEquivPerBatch = hasBatchLogs ? (equivStandardPortions / totalBatchesCooked).toFixed(1) : 0;
                      const expectedPortions = Number(tmpl.expectedPortions) || 40;
                      const yieldEfficiency = (hasBatchLogs && expectedPortions > 0) ? ((avgEquivPerBatch / expectedPortions) * 100).toFixed(1) : 0;

                      const avgRevPerBatch = hasBatchLogs ? Math.round(templateRevenue / totalBatchesCooked) : 0;
                      const avgCostPerBatch = hasBatchLogs ? Math.round(totalBatchCost / totalBatchesCooked) : tmpl.batchCost;
                      const avgGrossProfitPerBatch = avgRevPerBatch - avgCostPerBatch;
                      const batchProfitMargin = avgRevPerBatch > 0 ? ((avgGrossProfitPerBatch / avgRevPerBatch) * 100).toFixed(1) : '0.0';

                      const bigPercent = totalBowlsSold > 0 ? Math.round((bigBowlCount / totalBowlsSold) * 100) : 0;
                      const smallPercent = totalBowlsSold > 0 ? (100 - bigPercent) : 0;

                      return (
                        <div key={tmpl.id} style={{
                          backgroundColor: 'var(--bg-body)',
                          border: '1px solid var(--border)',
                          borderRadius: '10px',
                          padding: '16px',
                          marginTop: '12px'
                        }}>
                          {/* Header of item */}
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border)', paddingBottom: '10px', marginBottom: '14px', flexWrap: 'wrap', gap: '8px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              <span style={{ fontSize: '1.1rem', fontWeight: '900', color: 'var(--primary)' }}>{tmpl.name}</span>
                              <span style={{ fontSize: '0.72rem', backgroundColor: 'rgba(234, 88, 12, 0.1)', color: 'var(--primary)', padding: '2px 8px', borderRadius: '4px', fontWeight: 'bold' }}>
                                換算單位：1 {tmpl.batchUnit} (預期標準 {tmpl.expectedPortions} 份)
                              </span>
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <button
                                type="button"
                                onClick={() => {
                                  const currentYM = reportRangeType === 'thisMonth' ? getTodayLocalDate().slice(0, 7) : (targetReports.length > 0 ? targetReports[0].month.slice(0, 7) : getTodayLocalDate().slice(0, 7));
                                  setBatchLogMonth(currentYM);
                                  setBatchLogTemplateId(tmpl.id);
                                  setBatchLogTab('daily');
                                  setBatchLogEntryDate(getTodayLocalDate());
                                  const existingDaily = monthlyBatchLogs[currentYM]?.daily?.[getTodayLocalDate()]?.[tmpl.id];
                                  setBatchLogEntryCount(existingDaily !== undefined ? String(existingDaily) : '');
                                  setBatchLogEntryCost(String(monthlyBatchLogs[currentYM]?.daily?.[getTodayLocalDate()]?.[tmpl.id + '_cost'] || tmpl.batchCost || '350'));
                                  setBatchLogEntryNotes(monthlyBatchLogs[currentYM]?.daily?.[getTodayLocalDate()]?.[tmpl.id + '_notes'] || '');

                                  const existingCount = monthlyBatchLogs[currentYM]?.[tmpl.id] || '';
                                  const existingCost = monthlyBatchLogs[currentYM]?.[tmpl.id + '_cost'] || tmpl.batchCost || '350';
                                  setBatchLogCount(existingCount ? String(existingCount) : '');
                                  setBatchLogCost(String(existingCost));
                                  setBatchLogNotes(monthlyBatchLogs[currentYM]?.[tmpl.id + '_notes'] || '');
                                  setShowBatchLogModal(true);
                                }}
                                style={{ padding: '3px 8px', fontSize: '0.7rem', border: '1px solid #8b5cf6', backgroundColor: 'rgba(139, 92, 246, 0.08)', color: '#7c3aed', borderRadius: '4px', cursor: 'pointer', fontWeight: 'bold' }}
                              >
                                ✍️ 登錄/每日明細
                              </button>

                              <button
                                type="button"
                                onClick={() => {
                                  setEditingBatchTemplate(tmpl);
                                  setTmplName(tmpl.name);
                                  setTmplUnit(tmpl.batchUnit);
                                  setTmplCat(tmpl.category);
                                  setTmplSmallLabel(tmpl.portionSpecs[0]?.label || '小碗');
                                  setTmplBigLabel(tmpl.portionSpecs[1]?.label || '大碗');
                                  setTmplBigWeight(String(tmpl.portionSpecs[1]?.weight || 1.35));
                                  setTmplExpectedPortions(String(tmpl.expectedPortions || 40));
                                  setTmplCost(String(tmpl.batchCost || 350));
                                  setTmplNote(tmpl.note || '');
                                  setShowBatchTemplateModal(true);
                                }}
                                style={{ padding: '3px 8px', fontSize: '0.7rem', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-muted)', borderRadius: '4px', cursor: 'pointer' }}
                              >
                                ⚙️ 編輯設定
                              </button>
                            </div>
                          </div>

                          {/* Analysis Metric Cards */}
                          {hasBatchLogs ? (
                            <>
                              <div style={{
                                display: 'grid',
                                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                                gap: '12px',
                                marginBottom: '14px'
                              }}>
                                {/* 1. 本期製作鍋數 */}
                                <div style={{ backgroundColor: 'var(--bg-card)', padding: '12px', borderRadius: '8px', border: '1px solid var(--border)' }}>
                                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>🍲 本期製作總量</div>
                                  <div style={{ fontSize: '1.25rem', fontWeight: '900', color: '#8b5cf6', marginTop: '2px' }}>
                                    {totalBatchesCooked} <span style={{ fontSize: '0.8rem' }}>{tmpl.batchUnit}</span>
                                  </div>
                                  <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                                    物料總成本: NT$ {totalBatchCost.toLocaleString()}
                                  </div>
                                  {totalLoggedDays > 0 ? (
                                    <div style={{ fontSize: '0.68rem', color: '#7c3aed', fontWeight: 'bold', marginTop: '2px' }}>
                                      📅 依每日累計 (已登記 {totalLoggedDays} 天)
                                    </div>
                                  ) : (
                                    <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                                      🗓️ 整月快速設定
                                    </div>
                                  )}
                                </div>

                                {/* 2. 實際總售出碗數 */}
                                <div style={{ backgroundColor: 'var(--bg-card)', padding: '12px', borderRadius: '8px', border: '1px solid var(--border)' }}>
                                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>🥣 POS 實售總碗數</div>
                                  <div style={{ fontSize: '1.25rem', fontWeight: '900', color: 'var(--text-main)', marginTop: '2px' }}>
                                    {totalBowlsSold} <span style={{ fontSize: '0.8rem' }}>碗</span>
                                  </div>
                                  <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                                    大碗: {bigBowlCount} ({bigPercent}%) | 小碗: {smallBowlCount} ({smallPercent}%)
                                  </div>
                                </div>

                                {/* 3. 每鍋平均產出碗數 */}
                                <div style={{ backgroundColor: 'rgba(22, 163, 74, 0.05)', padding: '12px', borderRadius: '8px', border: '1.5px solid #16a34a' }}>
                                  <div style={{ fontSize: '0.72rem', color: '#16a34a', fontWeight: 'bold' }}>⭐ 每{tmpl.batchUnit}平均產出碗數</div>
                                  <div style={{ fontSize: '1.35rem', fontWeight: '900', color: '#16a34a', marginTop: '2px' }}>
                                    {avgBowlsPerBatch} <span style={{ fontSize: '0.85rem' }}>碗/{tmpl.batchUnit}</span>
                                  </div>
                                  <div style={{ fontSize: '0.7rem', color: 'var(--text-main)', marginTop: '2px', fontWeight: 'bold' }}>
                                    🥣 大碗 {avgBigPerBatch} 碗 ＋ 小碗 {avgSmallPerBatch} 碗
                                  </div>
                                </div>

                                {/* 4. 等效產能達成率 */}
                                <div style={{ backgroundColor: 'var(--bg-card)', padding: '12px', borderRadius: '8px', border: '1px solid var(--border)' }}>
                                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>⚖️ 等效產能與達成率</div>
                                  <div style={{ fontSize: '1.25rem', fontWeight: '900', color: Number(yieldEfficiency) >= 95 ? '#16a34a' : '#ea580c', marginTop: '2px' }}>
                                    {avgEquivPerBatch} <span style={{ fontSize: '0.75rem' }}>等效碗 (達成 {yieldEfficiency}%)</span>
                                  </div>
                                  <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                                    標準預期: {tmpl.expectedPortions} 碗 (大碗權重 x{bigWeight})
                                  </div>
                                </div>

                                {/* 5. 每鍋營收與預估毛利 */}
                                <div style={{ backgroundColor: 'var(--bg-card)', padding: '12px', borderRadius: '8px', border: '1px solid var(--border)' }}>
                                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>💰 每{tmpl.batchUnit}營收與毛利</div>
                                  <div style={{ fontSize: '1.25rem', fontWeight: '900', color: 'var(--primary)', marginTop: '2px' }}>
                                    NT$ {avgRevPerBatch.toLocaleString()} <span style={{ fontSize: '0.75rem' }}>/ {tmpl.batchUnit}</span>
                                  </div>
                                  <div style={{ fontSize: '0.68rem', color: '#16a34a', fontWeight: 'bold', marginTop: '2px' }}>
                                    每{tmpl.batchUnit}毛利: NT$ {avgGrossProfitPerBatch.toLocaleString()} ({batchProfitMargin}%)
                                  </div>
                                </div>
                              </div>

                              {/* Progress bar of big vs small bowls */}
                              <div style={{ marginBottom: '6px' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem', fontWeight: 'bold', marginBottom: '4px' }}>
                                  <span style={{ color: '#2563eb' }}>🍜 大碗售出: {bigBowlCount} 碗 (佔 {bigPercent}%) ➔ 每{tmpl.batchUnit}平均 {avgBigPerBatch} 碗</span>
                                  <span style={{ color: '#ea580c' }}>🥣 小碗售出: {smallBowlCount} 碗 (佔 {smallPercent}%) ➔ 每{tmpl.batchUnit}平均 {avgSmallPerBatch} 碗</span>
                                </div>
                                <div style={{ height: '8px', width: '100%', backgroundColor: 'var(--border)', borderRadius: '4px', overflow: 'hidden', display: 'flex' }}>
                                  <div style={{ width: `${bigPercent}%`, backgroundColor: '#2563eb' }} title={`大碗 ${bigPercent}%`} />
                                  <div style={{ width: `${smallPercent}%`, backgroundColor: '#ea580c' }} title={`小碗 ${smallPercent}%`} />
                                </div>
                              </div>
                            </>
                          ) : (
                            <div style={{
                              padding: '16px',
                              backgroundColor: 'var(--bg-card)',
                              borderRadius: '8px',
                              border: '1px dashed var(--border)',
                              textAlign: 'center'
                            }}>
                              <p style={{ margin: '0 0 8px 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                                💡 本區間目前累計售出 <strong>{totalBowlsSold} 碗</strong> (大碗 {bigBowlCount} 碗、小碗 {smallBowlCount} 碗)，營收 <strong>NT$ {templateRevenue.toLocaleString()}</strong>。
                              </p>
                              <p style={{ margin: '0 0 12px 0', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                                尚未登錄本期製作的總{tmpl.batchUnit}數。點擊下方按鈕登錄後，系統將立即自動換算每{tmpl.batchUnit}產出大碗/小碗數與毛利效益！
                              </p>
                              <button
                                type="button"
                                onClick={() => {
                                  const currentYM = reportRangeType === 'thisMonth' ? getTodayLocalDate().slice(0, 7) : (targetReports.length > 0 ? targetReports[0].month.slice(0, 7) : getTodayLocalDate().slice(0, 7));
                                  setBatchLogMonth(currentYM);
                                  setBatchLogTemplateId(tmpl.id);
                                  setBatchLogCount('');
                                  setBatchLogCost(String(tmpl.batchCost || 350));
                                  setBatchLogNotes('');
                                  setShowBatchLogModal(true);
                                }}
                                style={{
                                  padding: '6px 16px',
                                  fontSize: '0.78rem',
                                  fontWeight: 'bold',
                                  backgroundColor: 'var(--primary)',
                                  color: 'white',
                                  border: 'none',
                                  borderRadius: '6px',
                                  cursor: 'pointer'
                                }}
                              >
                                ✍️ 登錄 {tmpl.name} 製作{tmpl.batchUnit}數
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  )}


                  {/* 🏷️ Module 3: 規格形式選擇、全店大小碗總比例與個別商品統計 */}
                  {monthlyReportVisibility.specsBreakdown !== false && (() => {
                    // 1. Discover all distinct radio specification groups defined across backend menuItems
                    const availableSpecGroups = [];
                    (menuItems || []).forEach(item => {
                      if (item.customizations && typeof item.customizations === 'object') {
                        Object.entries(item.customizations).forEach(([key, group]) => {
                          if (group && group.type === 'radio' && Array.isArray(group.options) && group.options.length > 0) {
                            const groupTitle = group.name || group.title || (key === 'size' ? '份量大小' : '自訂規格');
                            let existing = availableSpecGroups.find(g => g.title === groupTitle);
                            const optionLabels = group.options.map(o => o.label || o.name || '').filter(Boolean);
                            if (!existing) {
                              existing = {
                                key,
                                title: groupTitle,
                                options: optionLabels,
                                productNames: [item.name]
                              };
                              availableSpecGroups.push(existing);
                            } else {
                              optionLabels.forEach(lbl => {
                                if (!existing.options.includes(lbl)) existing.options.push(lbl);
                              });
                              if (!existing.productNames.includes(item.name)) existing.productNames.push(item.name);
                            }
                          }
                        });
                      }
                    });

                    // Default fallback if no custom groups in database
                    if (availableSpecGroups.length === 0) {
                      availableSpecGroups.push({
                        key: 'size',
                        title: '份量大小',
                        options: ['小碗', '大碗'],
                        productNames: ['綜合麵線', '蚵仔麵線', '雙腸麵線', '豬肚麵線', '肉羹麵線', '花枝羹麵線', '貢丸麵線', '清麵線']
                      });
                    }

                    // Active Spec Group
                    const activeGroup = availableSpecGroups.find(g => g.title === selectedSpecGroupName) || availableSpecGroups[0];

                    // 2. Aggregate sales for products possessing this specification within the target period
                    const optionStats = {};
                    activeGroup.options.forEach(opt => {
                      optionStats[opt] = { count: 0, revenue: 0 };
                    });

                    let totalGroupVolume = 0;
                    let totalGroupRevenue = 0;
                    const productBreakdownMap = {};

                    // Loop through orders in the target date range
                    orders.filter(o => {
                      if (o.status !== 'completed' && o.status !== 'received') return false;
                      let dStr = '';
                      if (o.timestamp) dStr = new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
                      else if (o.time) dStr = o.time.slice(0, 10);
                      else if (o.created_at) dStr = new Date(o.created_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
                      return dStr >= range.start && dStr <= range.end;
                    }).forEach(o => {
                      const itemsArr = Array.isArray(o.items) ? o.items : (o.items?.cart || []);
                      itemsArr.forEach(it => {
                        const rawName = (it.name || '').replace(/\s*\([大中小]+\)/g, '').trim();
                        if (!rawName) return;

                        // Check if this product possesses this specification
                        const isPossessed = activeGroup.productNames.includes(rawName) || 
                                            (activeGroup.title === '份量大小' && (rawName.includes('麵線') || rawName.includes('清麵線') || rawName.includes('綜合')));
                        if (!isPossessed) return;

                        const qty = Number(it.quantity) || 1;
                        const price = Number(it.totalPrice) || ((Number(it.price) || 0) * qty);

                        totalGroupVolume += qty;
                        totalGroupRevenue += price;

                        if (!productBreakdownMap[rawName]) {
                          productBreakdownMap[rawName] = {
                            name: rawName,
                            totalQty: 0,
                            totalRevenue: 0,
                            options: {}
                          };
                          activeGroup.options.forEach(opt => {
                            productBreakdownMap[rawName].options[opt] = 0;
                          });
                        }

                        productBreakdownMap[rawName].totalQty += qty;
                        productBreakdownMap[rawName].totalRevenue += price;

                        // Detect which option was ordered
                        const specs = Array.isArray(it.specs) ? it.specs : (typeof it.specs === 'string' ? [it.specs] : []);
                        let matchedOpt = '';
                        for (const s of specs) {
                          const sStr = typeof s === 'object' && s ? (s.value || s.name || '') : String(s);
                          const found = activeGroup.options.find(opt => sStr.includes(opt));
                          if (found) {
                            matchedOpt = found;
                            break;
                          }
                        }

                        if (!matchedOpt) {
                          const foundNameOpt = activeGroup.options.find(opt => it.name?.includes(opt) || rawName.includes(opt));
                          if (foundNameOpt) {
                            matchedOpt = foundNameOpt;
                          } else {
                            matchedOpt = activeGroup.options[0] || '小碗';
                          }
                        }

                        if (!optionStats[matchedOpt]) {
                          optionStats[matchedOpt] = { count: 0, revenue: 0 };
                        }
                        optionStats[matchedOpt].count += qty;
                        optionStats[matchedOpt].revenue += price;

                        productBreakdownMap[rawName].options[matchedOpt] = (productBreakdownMap[rawName].options[matchedOpt] || 0) + qty;
                      });
                    });

                    const productList = Object.values(productBreakdownMap).sort((a, b) => b.totalQty - a.totalQty);

                    return (
                      <div style={{
                        backgroundColor: 'var(--bg-card)',
                        border: '1px solid var(--border)',
                        borderRadius: '12px',
                        padding: '20px',
                        marginBottom: '20px',
                        boxShadow: 'var(--shadow-sm)'
                      }}>
                        {/* Header & Spec Group Selector */}
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '10px' }}>
                          <div>
                            <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 'bold', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <span>🏷️</span> 商品規格銷售與總佔比分析
                            </h4>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                              切換規格形式，查看該規格在全店的總體佔比（如大小碗總比例），以及具備該規格之商品明細
                            </div>
                          </div>

                          <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>規格形式:</span>
                            {availableSpecGroups.map(grp => (
                              <button
                                key={grp.title}
                                type="button"
                                onClick={() => setSelectedSpecGroupName(grp.title)}
                                style={{
                                  padding: '5px 12px',
                                  fontSize: '0.78rem',
                                  borderRadius: '6px',
                                  border: activeGroup.title === grp.title ? '1.5px solid var(--primary)' : '1px solid var(--border)',
                                  backgroundColor: activeGroup.title === grp.title ? 'var(--primary)' : 'var(--bg-body)',
                                  color: activeGroup.title === grp.title ? 'white' : 'var(--text-main)',
                                  fontWeight: 'bold',
                                  cursor: 'pointer',
                                  transition: 'all 0.15s'
                                }}
                              >
                                {grp.title === '份量大小' ? '🍜 份量大小 (大碗 / 小碗)' : grp.title}
                              </button>
                            ))}

                            <button
                              type="button"
                              onClick={() => handleToggleMonthlyModule('specsBreakdown', false)}
                              style={{ padding: '5px 8px', fontSize: '0.72rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-muted)', cursor: 'pointer', marginLeft: '6px' }}
                              title="隱藏此統計模組"
                            >
                              ✕ 隱藏此統計
                            </button>
                          </div>
                        </div>

                        {/* Aggregate Total Ratio & Volume Dashboard */}
                        <div style={{
                          backgroundColor: 'var(--bg-body)',
                          border: '1px solid var(--border)',
                          borderRadius: '10px',
                          padding: '16px',
                          marginBottom: '18px'
                        }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
                            <div>
                              <span style={{ fontSize: '0.88rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                                📊 全店「{activeGroup.title}」銷售總額與規格總比例
                              </span>
                              <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginLeft: '8px' }}>
                                (累計實售 <strong>{totalGroupVolume.toLocaleString()}</strong> 份 / 總營收 <strong>NT$ {totalGroupRevenue.toLocaleString()}</strong>)
                              </span>
                            </div>
                          </div>

                          {/* Cards for each spec option */}
                          <div style={{
                            display: 'grid',
                            gridTemplateColumns: `repeat(auto-fit, minmax(200px, 1fr))`,
                            gap: '12px',
                            marginBottom: '14px'
                          }}>
                            {activeGroup.options.map((opt, oIdx) => {
                              const count = optionStats[opt]?.count || 0;
                              const rev = optionStats[opt]?.revenue || 0;
                              const pct = totalGroupVolume > 0 ? ((count / totalGroupVolume) * 100).toFixed(1) : '0.0';
                              const isBig = opt.includes('大');
                              const themeColor = isBig ? '#2563eb' : (oIdx === 0 ? '#ea580c' : '#10b981');

                              return (
                                <div key={opt} style={{
                                  backgroundColor: 'var(--bg-card)',
                                  padding: '12px 14px',
                                  borderRadius: '8px',
                                  border: `1.5px solid ${themeColor}`,
                                  boxShadow: 'var(--shadow-sm)'
                                }}>
                                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                    <span style={{ fontSize: '0.85rem', fontWeight: '900', color: themeColor }}>
                                      {isBig ? '🍜' : '🥣'} {opt}
                                    </span>
                                    <span style={{
                                      backgroundColor: themeColor,
                                      color: 'white',
                                      padding: '2px 8px',
                                      borderRadius: '10px',
                                      fontSize: '0.72rem',
                                      fontWeight: '900'
                                    }}>
                                      佔比 {pct}%
                                    </span>
                                  </div>
                                  <div style={{ fontSize: '1.4rem', fontWeight: '900', color: 'var(--text-main)', marginTop: '4px' }}>
                                    {count.toLocaleString()} <span style={{ fontSize: '0.8rem', fontWeight: 'normal', color: 'var(--text-muted)' }}>碗/份</span>
                                  </div>
                                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                                    累計營收: <strong style={{ color: themeColor }}>NT$ {rev.toLocaleString()}</strong>
                                  </div>
                                </div>
                              );
                            })}
                          </div>

                          {/* Full-width Aggregate Proportion Bar */}
                          {totalGroupVolume > 0 && (
                            <div>
                              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.72rem', fontWeight: 'bold', marginBottom: '4px' }}>
                                {activeGroup.options.map((opt, oIdx) => {
                                  const count = optionStats[opt]?.count || 0;
                                  const pct = totalGroupVolume > 0 ? ((count / totalGroupVolume) * 100).toFixed(1) : '0.0';
                                  const isBig = opt.includes('大');
                                  const themeColor = isBig ? '#2563eb' : (oIdx === 0 ? '#ea580c' : '#10b981');
                                  return (
                                    <span key={opt} style={{ color: themeColor }}>
                                      {opt}: {count} 碗 ({pct}%)
                                    </span>
                                  );
                                })}
                              </div>
                              <div style={{ height: '10px', width: '100%', backgroundColor: 'var(--border)', borderRadius: '5px', overflow: 'hidden', display: 'flex' }}>
                                {activeGroup.options.map((opt, oIdx) => {
                                  const count = optionStats[opt]?.count || 0;
                                  const pct = totalGroupVolume > 0 ? ((count / totalGroupVolume) * 100).toFixed(1) : 0;
                                  const isBig = opt.includes('大');
                                  const themeColor = isBig ? '#2563eb' : (oIdx === 0 ? '#ea580c' : '#10b981');
                                  return (
                                    <div
                                      key={opt}
                                      style={{ width: `${pct}%`, backgroundColor: themeColor, transition: 'width 0.3s ease' }}
                                      title={`${opt}: ${pct}%`}
                                    />
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>

                        {/* Individual Products Breakdown Table */}
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                          <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                            📋 擁有「{activeGroup.title}」規格之個別商品銷量明細
                          </span>
                          <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                            共 {productList.length} 項商品
                          </span>
                        </div>

                        {productList.length === 0 ? (
                          <div style={{ padding: '24px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.85rem', backgroundColor: 'var(--bg-body)', borderRadius: '8px' }}>
                            此月份區間尚無此規格之相關餐點銷售數據
                          </div>
                        ) : (
                          <div style={{ overflowX: 'auto', backgroundColor: 'var(--bg-body)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                              <thead>
                                <tr style={{ backgroundColor: 'var(--bg-input)', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                                  <th style={{ padding: '8px 12px' }}>商品名稱</th>
                                  <th style={{ padding: '8px 12px' }}>總實售量</th>
                                  {activeGroup.options.map(opt => (
                                    <th key={opt} style={{ padding: '8px 12px' }}>{opt} (銷量 / 佔比)</th>
                                  ))}
                                  <th style={{ padding: '8px 12px', minWidth: '130px' }}>規格比例長條</th>
                                  <th style={{ padding: '8px 12px', textAlign: 'right' }}>商品累計營收</th>
                                </tr>
                              </thead>
                              <tbody>
                                {productList.map(prod => {
                                  return (
                                    <tr key={prod.name} style={{ borderBottom: '1px solid var(--border)' }}>
                                      <td style={{ padding: '10px 12px', fontWeight: 'bold', color: 'var(--primary)' }}>
                                        {prod.name}
                                      </td>
                                      <td style={{ padding: '10px 12px', fontWeight: 'bold' }}>
                                        {prod.totalQty} 碗
                                      </td>
                                      {activeGroup.options.map(opt => {
                                        const oQty = prod.options[opt] || 0;
                                        const oPct = prod.totalQty > 0 ? Math.round((oQty / prod.totalQty) * 100) : 0;
                                        const isBig = opt.includes('大');
                                        const colColor = isBig ? '#2563eb' : '#ea580c';
                                        return (
                                          <td key={opt} style={{ padding: '10px 12px' }}>
                                            <strong style={{ color: colColor }}>{oQty}</strong> 碗
                                            <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginLeft: '4px' }}>
                                              ({oPct}%)
                                            </span>
                                          </td>
                                        );
                                      })}
                                      <td style={{ padding: '10px 12px' }}>
                                        <div style={{ height: '7px', width: '100%', backgroundColor: 'var(--border)', borderRadius: '4px', overflow: 'hidden', display: 'flex' }}>
                                          {activeGroup.options.map((opt, oIdx) => {
                                            const oQty = prod.options[opt] || 0;
                                            const oPct = prod.totalQty > 0 ? Math.round((oQty / prod.totalQty) * 100) : 0;
                                            const isBig = opt.includes('大');
                                            const barColor = isBig ? '#2563eb' : (oIdx === 0 ? '#ea580c' : '#10b981');
                                            return (
                                              <div
                                                key={opt}
                                                style={{ width: `${oPct}%`, backgroundColor: barColor }}
                                                title={`${opt}: ${oPct}%`}
                                              />
                                            );
                                          })}
                                        </div>
                                      </td>
                                      <td style={{ padding: '10px 12px', textAlign: 'right', fontWeight: 'bold', color: '#16a34a' }}>
                                        NT$ {prod.totalRevenue.toLocaleString()}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* 🛵 門市現場 vs 外送雙平台 (Uber Eats & foodpanda) 效益與抽成深度分析 */}
                  {monthlyReportVisibility.deliveryPlatforms !== false && (() => {
                    const isUberOrder = (o) => (
                      o.type === 'uber' ||
                      o.type === 'ubereats' ||
                      o.paymentMethod === 'ubereats' ||
                      String(o.serialNum || o.order_number || '').startsWith('U-')
                    );

                    const isPandaOrder = (o) => (
                      o.type === 'foodpanda' ||
                      o.type === 'panda' ||
                      o.paymentMethod === 'foodpanda' ||
                      String(o.serialNum || o.order_number || '').startsWith('P-')
                    );

                    const targetOrders = orders.filter(o => {
                      if (o.status !== 'completed' && o.status !== 'received') return false;
                      const dStr = new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
                      return dStr >= range.start && dStr <= range.end;
                    });

                    let storeOrders = 0, storeRev = 0, storeBig = 0, storeSmall = 0;
                    let uberOrders = 0, uberGross = 0, uberNet = 0, uberBig = 0, uberSmall = 0;
                    let pandaOrders = 0, pandaGross = 0, pandaNet = 0, pandaBig = 0, pandaSmall = 0;
                    const deliveryItemCounts = {};

                    targetOrders.forEach(o => {
                      const isUber = isUberOrder(o);
                      const isPanda = isPandaOrder(o);
                      const rev = Number(o.total) || 0;
                      const itemsArr = Array.isArray(o.items) ? o.items : (o.items?.cart || []);

                      if (isUber) {
                        uberOrders++;
                        uberNet += rev;
                        const orig = Number(o.items?.originalTotal) || Number(o.original_total) || 0;
                        uberGross += (orig > 0 ? orig : Math.round(rev / (1 - 0.315)));
                      } else if (isPanda) {
                        pandaOrders++;
                        pandaNet += rev;
                        const orig = Number(o.items?.originalTotal) || Number(o.original_total) || 0;
                        pandaGross += (orig > 0 ? orig : Math.round(rev / (1 - 0.35)));
                      } else {
                        storeOrders++;
                        storeRev += rev;
                      }

                      itemsArr.forEach(it => {
                        const displayName = getItemDisplayNameWithSize(it);
                        const rawName = String(it.name || '').trim();
                        const isBig = displayName.includes('(大碗)');
                        const isSmall = displayName.includes('(小碗)');
                        const qty = Number(it.quantity) || 1;
                        const isStandaloneBun = (rawName.includes('肉包') || rawName.includes('包子')) && !rawName.includes('麵線') && !rawName.includes('+');
                        const isBulkPack = rawName.includes('量販') || rawName.includes('10顆') || rawName.includes('10入');
                        const bunPieces = isStandaloneBun
                          ? (isBulkPack ? (qty * 10) : ((rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('兩顆')) ? qty * 2 : qty))
                          : ((rawName.includes('+') && (rawName.includes('肉包') || rawName.includes('包子')))
                              ? qty * ((rawName.includes('2顆') || rawName.includes('2入') || rawName.includes('(2顆)')) ? 2 : 1)
                              : 0);

                        if (isUber) {
                          if (isBig) uberBig += qty;
                          if (isSmall) uberSmall += qty;
                          if (isStandaloneBun) {
                            deliveryItemCounts['肉包'] = (deliveryItemCounts['肉包'] || 0) + bunPieces;
                          } else {
                            deliveryItemCounts[displayName] = (deliveryItemCounts[displayName] || 0) + qty;
                            if (bunPieces > 0) deliveryItemCounts['肉包'] = (deliveryItemCounts['肉包'] || 0) + bunPieces;
                          }
                        } else if (isPanda) {
                          if (isBig) pandaBig += qty;
                          if (isSmall) pandaSmall += qty;
                          if (isStandaloneBun) {
                            deliveryItemCounts['肉包'] = (deliveryItemCounts['肉包'] || 0) + bunPieces;
                          } else {
                            deliveryItemCounts[displayName] = (deliveryItemCounts[displayName] || 0) + qty;
                            if (bunPieces > 0) deliveryItemCounts['肉包'] = (deliveryItemCounts['肉包'] || 0) + bunPieces;
                          }
                        } else {
                          if (isBig) storeBig += qty;
                          if (isSmall) storeSmall += qty;
                        }
                      });
                    });

                    const uberFee = Math.max(0, uberGross - uberNet);
                    const pandaFee = Math.max(0, pandaGross - pandaNet);
                    const totalDeliveryOrders = uberOrders + pandaOrders;
                    const totalDeliveryGross = uberGross + pandaGross;
                    const totalDeliveryNet = uberNet + pandaNet;
                    const totalDeliveryFee = uberFee + pandaFee;
                    const totalDeliveryBig = uberBig + pandaBig;
                    const totalDeliverySmall = uberSmall + pandaSmall;

                    const totalAllOrders = storeOrders + totalDeliveryOrders;
                    const totalAllGross = storeRev + totalDeliveryGross;
                    const totalAllNet = storeRev + totalDeliveryNet;

                    const topDeliveryItems = Object.entries(deliveryItemCounts)
                      .sort((a, b) => b[1] - a[1])
                      .slice(0, 6);

                    return (
                      <div style={{
                        backgroundColor: 'var(--bg-card)',
                        border: '1px solid var(--border)',
                        borderRadius: '12px',
                        padding: '20px',
                        marginBottom: '20px',
                        boxShadow: 'var(--shadow-sm)'
                      }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', flexWrap: 'wrap', gap: '10px' }}>
                          <div>
                            <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 'bold', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <span>🛵</span> 門市現場 vs 外送雙平台 (Uber Eats & foodpanda) 效益與抽成深度分析
                            </h4>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                              統計區間內門市與外送平台之訂單量、原價總額、平台抽成佣金、實際進帳與麵線大小碗分佈
                            </div>
                          </div>

                          <button
                            type="button"
                            onClick={() => handleToggleMonthlyModule('deliveryPlatforms', false)}
                            style={{ padding: '5px 8px', fontSize: '0.72rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}
                            title="隱藏此統計模組"
                          >
                            ✕ 隱藏此統計
                          </button>
                        </div>

                        {/* 4 Summary Cards */}
                        <div style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                          gap: '12px',
                          marginBottom: '16px'
                        }}>
                          {/* 門市現場 */}
                          <div style={{ backgroundColor: 'var(--bg-body)', padding: '14px', borderRadius: '10px', border: '1.5px solid #10b981' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#059669' }}>🏪 門市現場 / 自取</span>
                              <span style={{ fontSize: '0.72rem', backgroundColor: 'rgba(16, 185, 129, 0.1)', color: '#059669', padding: '2px 8px', borderRadius: '10px', fontWeight: 'bold' }}>
                                100% 實收 (免抽成)
                              </span>
                            </div>
                            <div style={{ fontSize: '1.35rem', fontWeight: '900', color: 'var(--text-main)', marginTop: '6px' }}>
                              NT$ {storeRev.toLocaleString()}
                            </div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '4px', lineHeight: '1.4' }}>
                              <span>訂單: <strong>{storeOrders}</strong> 筆 (均消 NT$ {storeOrders ? Math.round(storeRev / storeOrders) : 0})</span><br/>
                              <span>🍜 麵線: <strong>大 {storeBig}</strong> / <strong>小 {storeSmall}</strong> 碗</span>
                            </div>
                          </div>

                          {/* Uber Eats */}
                          <div style={{ backgroundColor: 'var(--bg-body)', padding: '14px', borderRadius: '10px', border: '1.5px solid #059669' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#059669' }}>🛵 Uber Eats</span>
                              <span style={{ fontSize: '0.72rem', backgroundColor: 'rgba(5, 150, 105, 0.1)', color: '#059669', padding: '2px 8px', borderRadius: '10px', fontWeight: 'bold' }}>
                                抽成約 31.5%
                              </span>
                            </div>
                            <div style={{ fontSize: '1.35rem', fontWeight: '900', color: '#059669', marginTop: '6px' }}>
                              NT$ {uberNet.toLocaleString()} <span style={{ fontSize: '0.75rem', fontWeight: 'normal', color: 'var(--text-muted)' }}>(實收)</span>
                            </div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '4px', lineHeight: '1.4' }}>
                              <span>原價: NT$ {uberGross.toLocaleString()} (扣趴 -NT$ {uberFee.toLocaleString()})</span><br/>
                              <span>訂單: <strong>{uberOrders}</strong> 筆 (均消 NT$ {uberOrders ? Math.round(uberGross / uberOrders) : 0}) | 麵線: 大 {uberBig} / 小 {uberSmall}</span>
                            </div>
                          </div>

                          {/* foodpanda */}
                          <div style={{ backgroundColor: 'var(--bg-body)', padding: '14px', borderRadius: '10px', border: '1.5px solid #D70F64' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#D70F64' }}>🐼 foodpanda</span>
                              <span style={{ fontSize: '0.72rem', backgroundColor: 'rgba(215, 15, 100, 0.1)', color: '#D70F64', padding: '2px 8px', borderRadius: '10px', fontWeight: 'bold' }}>
                                抽成約 35%
                              </span>
                            </div>
                            <div style={{ fontSize: '1.35rem', fontWeight: '900', color: '#D70F64', marginTop: '6px' }}>
                              NT$ {pandaNet.toLocaleString()} <span style={{ fontSize: '0.75rem', fontWeight: 'normal', color: 'var(--text-muted)' }}>(實收)</span>
                            </div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '4px', lineHeight: '1.4' }}>
                              <span>原價: NT$ {pandaGross.toLocaleString()} (扣趴 -NT$ {pandaFee.toLocaleString()})</span><br/>
                              <span>訂單: <strong>{pandaOrders}</strong> 筆 (均消 NT$ {pandaOrders ? Math.round(pandaGross / pandaOrders) : 0}) | 麵線: 大 {pandaBig} / 小 {pandaSmall}</span>
                            </div>
                          </div>

                          {/* 外送雙平台總結 */}
                          <div style={{ backgroundColor: 'rgba(2, 132, 199, 0.05)', padding: '14px', borderRadius: '10px', border: '1.5px solid #0284c7' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#0284c7' }}>📊 外送雙平台總效益</span>
                              <span style={{ fontSize: '0.72rem', backgroundColor: '#0284c7', color: 'white', padding: '2px 8px', borderRadius: '10px', fontWeight: 'bold' }}>
                                外送佔比 {totalAllGross > 0 ? Math.round((totalDeliveryGross / totalAllGross) * 100) : 0}%
                              </span>
                            </div>
                            <div style={{ fontSize: '1.35rem', fontWeight: '900', color: '#0284c7', marginTop: '6px' }}>
                              NT$ {totalDeliveryNet.toLocaleString()} <span style={{ fontSize: '0.75rem', fontWeight: 'normal', color: 'var(--text-muted)' }}>(總實收)</span>
                            </div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '4px', lineHeight: '1.4' }}>
                              <span>原價總額: NT$ {totalDeliveryGross.toLocaleString()} (總佣金 -NT$ {totalDeliveryFee.toLocaleString()})</span><br/>
                              <span>總外送單: <strong>{totalDeliveryOrders}</strong> 筆 | 雙平台麵線: 大 {totalDeliveryBig} / 小 {totalDeliverySmall}</span>
                            </div>
                          </div>
                        </div>

                        {/* Comparison Table */}
                        <div style={{ overflowX: 'auto', backgroundColor: 'var(--bg-body)', borderRadius: '8px', border: '1px solid var(--border)', marginBottom: '14px' }}>
                          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                            <thead>
                              <tr style={{ backgroundColor: 'var(--bg-input)', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                                <th style={{ padding: '8px 12px' }}>點餐管道</th>
                                <th style={{ padding: '8px 12px' }}>訂單筆數 (佔比)</th>
                                <th style={{ padding: '8px 12px' }}>營業總額 (原價)</th>
                                <th style={{ padding: '8px 12px' }}>平台抽成佣金</th>
                                <th style={{ padding: '8px 12px' }}>實際進帳 (淨額)</th>
                                <th style={{ padding: '8px 12px' }}>平均客單價 (AOV)</th>
                                <th style={{ padding: '8px 12px' }}>麵線大碗 / 小碗銷量</th>
                              </tr>
                            </thead>
                            <tbody>
                              <tr style={{ borderBottom: '1px solid var(--border)' }}>
                                <td style={{ padding: '10px 12px', fontWeight: 'bold' }}>🏪 門市現場 (內用/外帶)</td>
                                <td style={{ padding: '10px 12px' }}>{storeOrders} 筆 ({totalAllOrders ? Math.round(storeOrders / totalAllOrders * 100) : 0}%)</td>
                                <td style={{ padding: '10px 12px', fontWeight: 'bold' }}>NT$ {storeRev.toLocaleString()}</td>
                                <td style={{ padding: '10px 12px', color: 'var(--text-muted)' }}>$0 (0%)</td>
                                <td style={{ padding: '10px 12px', fontWeight: 'bold', color: '#16a34a' }}>NT$ {storeRev.toLocaleString()}</td>
                                <td style={{ padding: '10px 12px' }}>NT$ {storeOrders ? Math.round(storeRev / storeOrders) : 0}</td>
                                <td style={{ padding: '10px 12px' }}>大 <strong>{storeBig}</strong> / 小 <strong>{storeSmall}</strong> 碗</td>
                              </tr>
                              <tr style={{ borderBottom: '1px solid var(--border)' }}>
                                <td style={{ padding: '10px 12px', fontWeight: 'bold', color: '#059669' }}>🛵 Uber Eats</td>
                                <td style={{ padding: '10px 12px' }}>{uberOrders} 筆 ({totalAllOrders ? Math.round(uberOrders / totalAllOrders * 100) : 0}%)</td>
                                <td style={{ padding: '10px 12px', fontWeight: 'bold' }}>NT$ {uberGross.toLocaleString()}</td>
                                <td style={{ padding: '10px 12px', color: '#ef4444' }}>-NT$ {uberFee.toLocaleString()} (~31.5%)</td>
                                <td style={{ padding: '10px 12px', fontWeight: 'bold', color: '#059669' }}>NT$ {uberNet.toLocaleString()}</td>
                                <td style={{ padding: '10px 12px' }}>NT$ {uberOrders ? Math.round(uberGross / uberOrders) : 0}</td>
                                <td style={{ padding: '10px 12px' }}>大 <strong>{uberBig}</strong> / 小 <strong>{uberSmall}</strong> 碗</td>
                              </tr>
                              <tr style={{ borderBottom: '1px solid var(--border)' }}>
                                <td style={{ padding: '10px 12px', fontWeight: 'bold', color: '#D70F64' }}>🐼 foodpanda</td>
                                <td style={{ padding: '10px 12px' }}>{pandaOrders} 筆 ({totalAllOrders ? Math.round(pandaOrders / totalAllOrders * 100) : 0}%)</td>
                                <td style={{ padding: '10px 12px', fontWeight: 'bold' }}>NT$ {pandaGross.toLocaleString()}</td>
                                <td style={{ padding: '10px 12px', color: '#ef4444' }}>-NT$ {pandaFee.toLocaleString()} (~35%)</td>
                                <td style={{ padding: '10px 12px', fontWeight: 'bold', color: '#D70F64' }}>NT$ {pandaNet.toLocaleString()}</td>
                                <td style={{ padding: '10px 12px' }}>NT$ {pandaOrders ? Math.round(pandaGross / pandaOrders) : 0}</td>
                                <td style={{ padding: '10px 12px' }}>大 <strong>{pandaBig}</strong> / 小 <strong>{pandaSmall}</strong> 碗</td>
                              </tr>
                              <tr style={{ backgroundColor: 'var(--bg-input)', fontWeight: 'bold' }}>
                                <td style={{ padding: '10px 12px' }}>總計 / 雙平台合計</td>
                                <td style={{ padding: '10px 12px' }}>{totalAllOrders} 筆 (100%)</td>
                                <td style={{ padding: '10px 12px' }}>NT$ {totalAllGross.toLocaleString()}</td>
                                <td style={{ padding: '10px 12px', color: '#ef4444' }}>-NT$ {totalDeliveryFee.toLocaleString()}</td>
                                <td style={{ padding: '10px 12px', color: '#16a34a' }}>NT$ {totalAllNet.toLocaleString()}</td>
                                <td style={{ padding: '10px 12px' }}>NT$ {totalAllOrders ? Math.round(totalAllGross / totalAllOrders) : 0}</td>
                                <td style={{ padding: '10px 12px' }}>大 <strong>{storeBig + totalDeliveryBig}</strong> / 小 <strong>{storeSmall + totalDeliverySmall}</strong> 碗</td>
                              </tr>
                            </tbody>
                          </table>
                        </div>

                        {/* Top 5 Delivery Items */}
                        {topDeliveryItems.length > 0 && (
                          <div style={{ backgroundColor: 'var(--bg-body)', padding: '12px 14px', borderRadius: '8px', border: '1px solid var(--border)' }}>
                            <div style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '8px' }}>
                              🔥 外送雙平台最熱銷品項 TOP 5 (大小碗已區分)
                            </div>
                            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                              {topDeliveryItems.map(([name, count], idx) => (
                                <div key={name} style={{
                                  backgroundColor: 'var(--bg-card)',
                                  border: idx === 0 ? '1.5px solid #f59e0b' : '1px solid var(--border)',
                                  padding: '6px 10px',
                                  borderRadius: '6px',
                                  fontSize: '0.75rem',
                                  display: 'flex',
                                  alignItems: 'center',
                                  gap: '6px'
                                }}>
                                  <span style={{ fontWeight: 'bold', color: idx === 0 ? '#f59e0b' : 'var(--text-muted)' }}>
                                    #{idx + 1}
                                  </span>
                                  <span style={{ fontWeight: 'bold', color: 'var(--text-main)' }}>{name}</span>
                                  <span style={{ backgroundColor: 'var(--primary)', color: 'white', padding: '1px 6px', borderRadius: '10px', fontSize: '0.7rem', fontWeight: 'bold' }}>
                                    {count} 份
                                  </span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* Weekday vs Weekend & Day-of-Week Insights */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '16px', marginBottom: '20px' }}>
                    {/* Weekday vs Weekend Card */}
                    {monthlyReportVisibility.weekdayWeekend !== false && (
                    <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '16px' }}>
                      <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--primary)', marginBottom: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>⚖️ 平日 (週一至週五) vs 假日 (週六日) 營收對比</span>
                        <button
                          type="button"
                          onClick={() => handleToggleMonthlyModule('weekdayWeekend', false)}
                          style={{ padding: '2px 6px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}
                          title="隱藏此統計"
                        >✕</button>
                      </div>
                      
                      <div style={{ display: 'flex', gap: '12px', marginBottom: '10px' }}>
                        <div style={{ flex: 1, backgroundColor: 'var(--bg-card)', padding: '10px', borderRadius: '8px', border: '1px solid var(--border)' }}>
                          <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>🏢 平日營業額 (佔 {weekdayPercent}%)</div>
                          <div style={{ fontSize: '1.15rem', fontWeight: '900', color: 'var(--text-main)', marginTop: '4px' }}>NT$ {weekdayRev.toLocaleString()}</div>
                          <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '6px', lineHeight: '1.4' }}>
                            <span>📅 日均 (營業 {weekdayDaysCount} 天): <strong>NT$ {weekdayAvgDaily.toLocaleString()}</strong></span><br/>
                            <span>🏷️ 平均客單價 (每單均消): <strong>NT$ {weekdayAvgTicket}</strong></span>
                          </div>
                        </div>

                        <div style={{ flex: 1, backgroundColor: 'var(--bg-card)', padding: '10px', borderRadius: '8px', border: '1px solid rgba(234, 88, 12, 0.4)' }}>
                          <div style={{ fontSize: '0.75rem', color: '#ea580c' }}>🏖️ 假日營業額 (佔 {weekendPercent}%)</div>
                          <div style={{ fontSize: '1.15rem', fontWeight: '900', color: '#ea580c', marginTop: '4px' }}>NT$ {weekendRev.toLocaleString()}</div>
                          <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '6px', lineHeight: '1.4' }}>
                            <span>📅 日均 (營業 {weekendDaysCount} 天): <strong>NT$ {weekendAvgDaily.toLocaleString()}</strong></span><br/>
                            <span>🏷️ 平均客單價 (每單均消): <strong>NT$ {weekendAvgTicket}</strong></span>
                          </div>
                        </div>
                      </div>

                      {/* Progress Bar */}
                      <div style={{ height: '8px', width: '100%', backgroundColor: 'var(--border)', borderRadius: '4px', overflow: 'hidden', display: 'flex' }}>
                        <div style={{ width: `${weekdayPercent}%`, backgroundColor: '#38bdf8' }} title={`平日 ${weekdayPercent}%`} />
                        <div style={{ width: `${weekendPercent}%`, backgroundColor: '#ea580c' }} title={`假日 ${weekendPercent}%`} />
                      </div>
                    </div>
                    )}

                    {/* Day of Week Mini Bar Chart */}
                    {monthlyReportVisibility.dayOfWeek !== false && (
                    <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '16px' }}>
                      <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--primary)', marginBottom: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>📊 週一至週日平均日營業額分佈</span>
                        <button
                          type="button"
                          onClick={() => handleToggleMonthlyModule('dayOfWeek', false)}
                          style={{ padding: '2px 6px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}
                          title="隱藏此統計"
                        >✕</button>
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: '6px', alignItems: 'flex-end', height: '90px' }}>
                        {dowStats.map((dow, idx) => {
                          const avg = dow.days > 0 ? Math.round(dow.rev / dow.days) : 0;
                          const maxAvg = Math.max(...dowStats.map(d => d.days > 0 ? d.rev / d.days : 0), 1);
                          const heightPct = Math.max(Math.round((avg / maxAvg) * 100), 10);
                          const isWeekend = idx >= 5;

                          return (
                            <div key={idx} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px', height: '100%', justifyContent: 'flex-end' }}>
                              <span style={{ fontSize: '0.65rem', fontWeight: 'bold', color: isWeekend ? '#ea580c' : 'var(--text-muted)' }}>
                                {avg > 0 ? `${Math.round(avg / 1000)}k` : '-'}
                              </span>
                              <div 
                                style={{
                                  width: '100%',
                                  height: `${heightPct}%`,
                                  backgroundColor: isWeekend ? '#ea580c' : '#38bdf8',
                                  borderRadius: '4px 4px 0 0',
                                  transition: 'height 0.3s ease'
                                }}
                                title={`${dow.name}: 平均日營收 NT$ ${avg.toLocaleString()} (${dow.days}天)`}
                              />
                              <span style={{ fontSize: '0.72rem', fontWeight: isWeekend ? '900' : 'bold', color: isWeekend ? '#ea580c' : 'var(--text-main)' }}>
                                {dow.name}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                    )}
                  </div>

                  {/* 🥬 各食材區間用量與採購統計 */}
                  {monthlyReportVisibility.ingredientUsage !== false && (() => {
                    const usageStats = computeIngredientUsageInRange(range.start, range.end);
                    const openDaysInRange = Math.max(1, weekdayDaysCount + weekendDaysCount);
                    return (
                      <div style={{
                        backgroundColor: 'var(--bg-card)',
                        border: '1px solid var(--border)',
                        borderRadius: '12px',
                        padding: '18px',
                        marginBottom: '20px',
                        boxShadow: 'var(--shadow-sm)'
                      }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
                          <div>
                            <h4 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 'bold', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                              <span>🥬</span> 各食材區間用量與採購統計 ({range.label})
                            </h4>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                              共 {usageStats.list.length} 種食材／耗材，累計 {usageStats.totalRecords} 筆進貨紀錄，總金額 <strong style={{ color: '#ea580c' }}>NT$ {usageStats.totalCost.toLocaleString()}</strong>（以區間內 {weekdayDaysCount + weekendDaysCount} 個營業日換算日均用量）
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleToggleMonthlyModule('ingredientUsage', false)}
                            style={{ padding: '4px 8px', fontSize: '0.72rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}
                            title="隱藏此統計模組"
                          >
                            ✕ 隱藏此統計
                          </button>
                        </div>

                        {usageStats.list.length === 0 ? (
                          <div style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.82rem', backgroundColor: 'var(--bg-body)', borderRadius: '8px' }}>
                            此統計區間內尚無食材進貨用量紀錄
                          </div>
                        ) : (
                          <div style={{ overflowX: 'auto', backgroundColor: 'var(--bg-body)', borderRadius: '8px', border: '1px solid var(--border)' }}>
                            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                              <thead>
                                <tr style={{ backgroundColor: 'var(--bg-input)', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                                  <th style={{ padding: '8px 12px' }}>食材 / 耗材品項</th>
                                  <th style={{ padding: '8px 12px' }}>區間總用量</th>
                                  <th style={{ padding: '8px 12px' }}>日均用量</th>
                                  <th style={{ padding: '8px 12px' }}>進貨次數</th>
                                  <th style={{ padding: '8px 12px' }}>平均單價</th>
                                  <th style={{ padding: '8px 12px', textAlign: 'right' }}>區間總金額</th>
                                  <th style={{ padding: '8px 12px', minWidth: '120px' }}>佔進貨成本比重</th>
                                  <th style={{ padding: '8px 12px' }}>主要供應商</th>
                                </tr>
                              </thead>
                              <tbody>
                                {usageStats.list.map(item => {
                                  const dailyAvgText = item.primaryUnit && item.primaryQty > 0
                                    ? `${(item.primaryQty / openDaysInRange).toFixed(2)} ${item.primaryUnit}/天`
                                    : '—';
                                  return (
                                    <tr key={item.name} style={{ borderBottom: '1px solid var(--border)' }}>
                                      <td style={{ padding: '9px 12px', fontWeight: 'bold', color: 'var(--text-main)' }}>{item.name}</td>
                                      <td style={{ padding: '9px 12px', fontWeight: 'bold', color: 'var(--primary)' }}>{item.qtyDisplay}</td>
                                      <td style={{ padding: '9px 12px', color: 'var(--text-muted)' }}>{dailyAvgText}</td>
                                      <td style={{ padding: '9px 12px' }}>{item.purchaseCount} 次</td>
                                      <td style={{ padding: '9px 12px', color: 'var(--text-muted)' }}>
                                        {item.avgUnitPrice !== null ? `NT$ ${item.avgUnitPrice.toLocaleString()} / ${item.primaryUnit}` : '多單位'}
                                      </td>
                                      <td style={{ padding: '9px 12px', textAlign: 'right', fontWeight: 'bold', color: '#ea580c' }}>
                                        NT$ {item.totalCost.toLocaleString()}
                                      </td>
                                      <td style={{ padding: '9px 12px' }}>
                                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                          <div style={{ flex: 1, height: '6px', backgroundColor: 'var(--border)', borderRadius: '3px', overflow: 'hidden' }}>
                                            <div style={{ width: `${Math.min(100, item.costShare)}%`, height: '100%', backgroundColor: '#ea580c' }} />
                                          </div>
                                          <span style={{ fontSize: '0.72rem', fontWeight: 'bold', minWidth: '38px', textAlign: 'right' }}>
                                            {item.costShare.toFixed(1)}%
                                          </span>
                                        </div>
                                      </td>
                                      <td style={{ padding: '9px 12px', fontSize: '0.75rem', color: 'var(--text-muted)' }}>{item.vendorsText}</td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                              <tfoot>
                                <tr style={{ backgroundColor: 'var(--bg-input)', fontWeight: 'bold' }}>
                                  <td style={{ padding: '10px 12px' }}>合計 ({usageStats.list.length} 項)</td>
                                  <td colSpan="4" style={{ padding: '10px 12px', color: 'var(--text-muted)' }}>共 {usageStats.totalRecords} 筆採購紀錄</td>
                                  <td style={{ padding: '10px 12px', textAlign: 'right', color: '#ea580c' }}>NT$ {usageStats.totalCost.toLocaleString()}</td>
                                  <td colSpan="2" style={{ padding: '10px 12px' }}>100.0%</td>
                                </tr>
                              </tfoot>
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {monthlyReportVisibility.monthlyLedger !== false && (
                  <div>
                  <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '16px' }}>根據資料庫中訂單交易額與支出流，每月進行自動化對帳與結算淨利。您也可以手動補登非系統記錄的人工營業額。</p>
                
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                    <thead>
                      <tr style={{ backgroundColor: 'var(--bg-input)', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                        <th style={{ padding: '10px 12px' }}>對帳日期</th>
                        <th style={{ padding: '10px 12px' }}>營業總收入</th>
                        <th style={{ padding: '10px 12px' }}>固定成本支出</th>
                        <th style={{ padding: '10px 12px' }}>進貨變動成本</th>
                        <th style={{ padding: '10px 12px' }}>💡 營運費用支出</th>
                        <th style={{ padding: '10px 12px' }}>合計總成本</th>
                        <th style={{ padding: '10px 12px' }}>單日預估淨利</th>
                        <th style={{ padding: '10px 12px' }}>財務健康狀態</th>
                        <th style={{ padding: '10px 12px', textAlign: 'center' }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {targetReports.length === 0 ? (
                        <tr>
                          <td colSpan="9" style={{ padding: '20px', textAlign: 'center', color: 'var(--text-muted)' }}>此月份無損益對帳資料可供彙整</td>
                        </tr>
                      ) : (
                        targetReports.map(report => {
                          const totalCost = report.fixedCosts + report.variableCosts + (report.expenses || 0);
                          const monthlyProfit = report.revenue - totalCost;
                          const isProfit = monthlyProfit >= 0;
                          return (
                            <tr key={report.month} style={{ borderBottom: '1px solid var(--border)' }}>
                              <td style={{ padding: '10px 12px', fontWeight: 'bold', fontSize: '0.85rem', color: 'var(--primary)' }}>
                                {report.month}
                                {report.revenue === 0 && (report.variableCosts > 0 || (report.expenses || 0) > 0) && (
                                  <span style={{ fontSize: '0.68rem', backgroundColor: '#fef3c7', color: '#b45309', padding: '1px 5px', borderRadius: '4px', marginLeft: '6px', fontWeight: 'normal' }}>
                                    {report.variableCosts > 0 ? '採購備料日' : '營運費用支出'}
                                  </span>
                                )}
                              </td>
                              <td style={{ padding: '10px 12px' }}>
                                <div style={{ fontWeight: 'bold', color: report.revenue > 0 ? '#16a34a' : 'var(--text-muted)', fontSize: '0.85rem' }}>NT$ {report.revenue}</div>
                                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                                  (系統: {report.systemRevenue || 0} | 人工: {report.manualRev || 0})
                                </div>
                              </td>
                              <td style={{ padding: '10px 12px', color: '#ef4444' }}>NT$ {report.fixedCosts}</td>
                              <td style={{ padding: '10px 12px', color: '#ea580c' }}>NT$ {report.variableCosts}</td>
                              <td style={{ padding: '10px 12px', color: '#6366f1', fontWeight: 'bold' }}>NT$ {report.expenses || 0}</td>
                              <td style={{ padding: '10px 12px', fontWeight: 'bold', color: '#ef4444' }}>NT$ {totalCost}</td>
                              <td style={{ padding: '10px 12px', fontWeight: '900', fontSize: '0.85rem', color: isProfit ? '#16a34a' : '#dc2626' }}>
                                NT$ {monthlyProfit}
                              </td>
                              <td style={{ padding: '10px 12px' }}>
                                <span style={{
                                  padding: '2px 8px',
                                  borderRadius: '12px',
                                  fontSize: '0.7rem',
                                  fontWeight: '600',
                                  backgroundColor: report.revenue === 0 && (report.variableCosts > 0 || (report.expenses || 0) > 0) 
                                    ? 'rgba(234, 88, 12, 0.1)' 
                                    : (isProfit ? 'rgba(34,197,94,0.1)' : 'rgba(239,68,68,0.1)'),
                                  color: report.revenue === 0 && (report.variableCosts > 0 || (report.expenses || 0) > 0) 
                                    ? '#ea580c' 
                                    : (isProfit ? '#16a34a' : '#ef4444')
                                }}>
                                  {report.revenue === 0 && (report.variableCosts > 0 || (report.expenses || 0) > 0) ? '📦 成本/費用支出' : (isProfit ? '🟢 盈餘利潤' : '🔴 營運虧損')}
                                </span>
                              </td>
                              <td style={{ padding: '10px 12px', textAlign: 'center' }}>
                                <button 
                                  onClick={() => {
                                    setManualRevDate(report.month);
                                    setManualRevAmount(report.manualRev || '');
                                    setShowManualRevModal(true);
                                  }}
                                  style={{ padding: '4px 8px', fontSize: '0.7rem', border: '1px solid var(--primary)', color: 'var(--primary)', backgroundColor: 'transparent', borderRadius: '4px', cursor: 'pointer', marginRight: '4px' }}
                                >
                                  ✏️ 登錄人工
                                </button>
                                {report.manualRev > 0 && (
                                  <button 
                                    onClick={() => handleDeleteManualRevenue(report.month)}
                                    style={{ padding: '4px 8px', fontSize: '0.7rem', border: '1px solid #ef4444', color: '#ef4444', backgroundColor: 'transparent', borderRadius: '4px', cursor: 'pointer' }}
                                  >
                                    🗑️ 清除
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                    {/* 🏆 Total Summary Row at bottom of Monthly Report Table */}
                    {targetReports.length > 0 && (
                      <tfoot style={{ borderTop: '2px solid var(--primary)', backgroundColor: 'rgba(255, 107, 53, 0.06)' }}>
                        <tr style={{ fontWeight: 'bold' }}>
                          <td style={{ padding: '12px 10px', color: 'var(--primary)', fontSize: '0.85rem' }}>
                            📊 區間累計總計 ({targetReports.length}天)
                          </td>
                          <td style={{ padding: '12px 10px', color: '#16a34a', fontSize: '0.9rem' }}>
                            NT$ {totalPeriodRev.toLocaleString()}
                          </td>
                          <td style={{ padding: '12px 10px', color: '#ef4444', fontSize: '0.9rem' }}>
                            NT$ {totalPeriodFixed.toLocaleString()}
                          </td>
                          <td style={{ padding: '12px 10px', color: '#ef4444', fontSize: '0.9rem' }}>
                            NT$ {totalPeriodVariable.toLocaleString()}
                          </td>
                          <td style={{ padding: '12px 10px', color: '#dc2626', fontSize: '0.9rem' }}>
                            NT$ {totalPeriodCost.toLocaleString()}
                          </td>
                          <td style={{ padding: '12px 10px', fontSize: '1.05rem', fontWeight: '900', color: isPeriodNetProfit ? '#16a34a' : '#dc2626' }}>
                            {totalPeriodNetProfit >= 0 ? '+' : ''}NT$ {totalPeriodNetProfit.toLocaleString()}
                          </td>
                          <td style={{ padding: '12px 10px' }}>
                            <span style={{
                              padding: '3px 8px',
                              borderRadius: '12px',
                              fontSize: '0.75rem',
                              fontWeight: '900',
                              backgroundColor: isPeriodNetProfit ? 'rgba(34,197,94,0.15)' : 'rgba(239,68,68,0.15)',
                              color: isPeriodNetProfit ? '#16a34a' : '#dc2626'
                            }}>
                              {isPeriodNetProfit ? '🟢 總預估月淨利 盈餘' : '🔴 總預估月淨利 虧損'}
                            </span>
                          </td>
                          <td style={{ padding: '12px 10px', textAlign: 'center', color: 'var(--text-muted)', fontSize: '0.75rem' }}>
                            淨利率 {netProfitMargin}%
                          </td>
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
                </div>
                )}
              </div>
            )})()}

            {/* 5. INVENTORY & WAREHOUSE SYSTEM */}
            {activeTab === 'inventory' && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '20px' }}>
                {/* Left Side: Stock List */}
                <div style={{ flex: '1 1 60%' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
                    <h4 style={{ fontSize: '0.9rem', fontWeight: 'bold', margin: 0 }}>📦 倉儲物料與食材庫存狀態</h4>
                    <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                        安全警戒數: <strong style={{ color: '#ef4444' }}>{inventory.filter(i => i.qty <= i.minStock).length}</strong>
                      </span>
                      <button 
                        onClick={() => setShowAddInventoryForm(!showAddInventoryForm)}
                        style={{ padding: '4px 8px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid var(--primary)', color: 'white', backgroundColor: 'var(--primary)', cursor: 'pointer', fontWeight: 'bold' }}
                      >
                        {showAddInventoryForm ? '✖ 關閉表單' : '➕ 新增物料品項'}
                      </button>
                    </div>
                  </div>

                  {/* Add Inventory Item Form */}
                  {showAddInventoryForm && (
                    <form onSubmit={handleAddInventoryItem} style={{
                      backgroundColor: 'var(--bg-card)',
                      border: '1px solid var(--border)',
                      borderRadius: '6px',
                      padding: '14px',
                      marginBottom: '16px',
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '10px',
                      alignItems: 'flex-end'
                    }}>
                      <div style={{ flex: '1 1 120px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <label style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>物料/食材名稱 *</label>
                        <input 
                          type="text" 
                          placeholder="例: 白胡椒粉"
                          required
                          value={newInvName}
                          onChange={(e) => setNewInvName(e.target.value)}
                          style={{ padding: '6px 8px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)' }}
                        />
                      </div>
                      <div style={{ flex: '1 1 80px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <label style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>目前庫存數量 *</label>
                        <input 
                          type="number" 
                          step="0.01"
                          placeholder="10"
                          required
                          value={newInvQty}
                          onChange={(e) => setNewInvQty(e.target.value)}
                          style={{ padding: '6px 8px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)' }}
                        />
                      </div>
                      <div style={{ flex: '1 1 60px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <label style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>單位 *</label>
                        <input 
                          type="text" 
                          placeholder="包/斤/個"
                          required
                          value={newInvUnit}
                          onChange={(e) => setNewInvUnit(e.target.value)}
                          style={{ padding: '6px 8px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)' }}
                        />
                      </div>
                      <div style={{ flex: '1 1 80px', display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <label style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>安全警告線 *</label>
                        <input 
                          type="number" 
                          placeholder="2"
                          required
                          value={newInvMin}
                          onChange={(e) => setNewInvMin(e.target.value)}
                          style={{ padding: '6px 8px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)' }}
                        />
                      </div>
                      <button 
                        type="submit" 
                        style={{ padding: '6px 12px', fontSize: '0.75rem', borderRadius: '4px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', height: '30px', cursor: 'pointer' }}
                      >
                        ➕ 新增
                      </button>
                    </form>
                  )}
                  <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: '6px' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                      <thead>
                        <tr style={{ backgroundColor: 'var(--bg-input)', borderBottom: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                          <th style={{ padding: '10px 12px' }}>項目</th>
                          <th style={{ padding: '10px 12px' }}>目前庫存</th>
                          <th style={{ padding: '10px 12px' }}>安全警戒線</th>
                          <th style={{ padding: '10px 12px' }}>狀態</th>
                          <th style={{ padding: '10px 12px' }}>⭐ POS 關注提醒</th>
                          <th style={{ padding: '10px 12px' }}>排序</th>
                          <th style={{ padding: '10px 12px', textAlign: 'center' }}>操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        {inventory.map((item, idx) => {
                          const isWarning = item.qty <= item.minStock;
                          const isOut = item.qty <= 0;
                          return (
                            <tr key={item.name} style={{ borderBottom: '1px solid var(--border)', backgroundColor: isWarning ? 'rgba(239, 68, 68, 0.02)' : 'transparent' }}>
                              <td style={{ padding: '10px 12px', fontWeight: 'bold' }}>{item.name}</td>
                              <td style={{ padding: '10px 12px', fontWeight: 'bold', fontSize: '0.85rem' }}>
                                {item.qty} {item.unit}
                              </td>
                              <td style={{ padding: '10px 12px', color: 'var(--text-muted)' }}>{item.minStock} {item.unit}</td>
                              <td style={{ padding: '10px 12px' }}>
                                <span style={{
                                  padding: '2px 8px',
                                  borderRadius: '12px',
                                  fontSize: '0.7rem',
                                  fontWeight: 'bold',
                                  backgroundColor: isOut ? 'rgba(239,68,68,0.15)' : (isWarning ? 'rgba(245,158,11,0.15)' : 'rgba(34,197,94,0.15)'),
                                  color: isOut ? '#ef4444' : (isWarning ? '#f59e0b' : '#16a34a')
                                }}>
                                  {isOut ? '🔴 缺貨' : (isWarning ? '🟡 偏低' : '🟢 正常')}
                                </span>
                              </td>
                              <td style={{ padding: '10px 12px' }}>
                                <button
                                  type="button"
                                  onClick={() => handleToggleWatchInventoryItem(item.name)}
                                  style={{
                                    padding: '3px 8px',
                                    fontSize: '0.75rem',
                                    borderRadius: '12px',
                                    border: item.isWatched !== false ? '1px solid #f59e0b' : '1px solid var(--border)',
                                    backgroundColor: item.isWatched !== false ? 'rgba(245, 158, 11, 0.15)' : 'var(--bg-body)',
                                    color: item.isWatched !== false ? '#d97706' : 'var(--text-muted)',
                                    cursor: 'pointer',
                                    fontWeight: 'bold',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '3px'
                                  }}
                                  title={item.isWatched !== false ? '點擊取消 POS 補貨關注提醒' : '點擊開啟 POS 補貨關注提醒'}
                                >
                                  {item.isWatched !== false ? '⭐ 關注中' : '⚪ 未關注'}
                                </button>
                              </td>
                              <td style={{ padding: '10px 12px' }}>
                                <div style={{ display: 'flex', gap: '4px' }}>
                                  <button
                                    type="button"
                                    disabled={idx === 0}
                                    onClick={() => handleMoveInventoryItem(idx, -1)}
                                    style={{ padding: '2px 6px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', cursor: idx === 0 ? 'not-allowed' : 'pointer' }}
                                  >
                                    ▲
                                  </button>
                                  <button
                                    type="button"
                                    disabled={idx === inventory.length - 1}
                                    onClick={() => handleMoveInventoryItem(idx, 1)}
                                    style={{ padding: '2px 6px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', cursor: idx === inventory.length - 1 ? 'not-allowed' : 'pointer' }}
                                  >
                                    ▼
                                  </button>
                                </div>
                              </td>
                              <td style={{ padding: '10px 12px', textAlign: 'center', display: 'flex', gap: '6px', justifyContent: 'center' }}>
                                <button 
                                  onClick={() => {
                                    setAdjItemName(item.name);
                                    setAdjType('add');
                                    const input = document.getElementById('adj-qty-input');
                                    if (input) input.focus();
                                  }}
                                  style={{ padding: '2px 6px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid var(--primary)', color: 'var(--primary)', backgroundColor: 'transparent', cursor: 'pointer', fontWeight: 'bold' }}
                                >
                                  盤點登記
                                </button>
                                <button 
                                  onClick={() => {
                                    setEditingInvItem(item);
                                    setEditInvUnit(item.unit || '');
                                    setEditInvQty(String(item.qty !== undefined ? item.qty : 0));
                                    setEditInvMinStock(String(item.minStock || 0));
                                    setEditInvIsWatched(item.isWatched !== false);
                                  }}
                                  style={{ padding: '2px 6px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid var(--primary)', color: 'var(--primary)', backgroundColor: 'transparent', cursor: 'pointer', fontWeight: 'bold' }}
                                >
                                  ✏️ 編輯
                                </button>
                                <button 
                                  onClick={() => handleDeleteInventoryItem(item.name)}
                                  style={{ padding: '2px 6px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid #ef4444', color: '#ef4444', backgroundColor: 'transparent', cursor: 'pointer', fontWeight: 'bold' }}
                                >
                                  🗑️ 刪除
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Right Side: Adjustment Form & Logs */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                  {/* Adjustment Form */}
                  <form onSubmit={handleManualInventoryAdjustment} style={{
                    backgroundColor: 'var(--bg-body)',
                    border: '1px solid var(--border)',
                    borderRadius: '6px',
                    padding: '16px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '12px'
                  }}>
                    <h5 style={{ fontSize: '0.85rem', fontWeight: 'bold', margin: 0, borderBottom: '1px solid var(--border)', paddingBottom: '8px' }}>
                      📋 倉儲食材/器具手動盤點異動
                    </h5>
                    
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>選擇項目</label>
                      <select 
                        value={adjItemName}
                        onChange={(e) => setAdjItemName(e.target.value)}
                        style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                        required
                      >
                        <option value="">-- 選擇庫存品項 --</option>
                        {inventory.map(item => (
                          <option key={item.name} value={item.name}>{item.name} ({item.unit})</option>
                        ))}
                      </select>
                    </div>

                    <div style={{ display: 'flex', gap: '10px' }}>
                      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>異動類型</label>
                        <select 
                          value={adjType}
                          onChange={(e) => setAdjType(e.target.value)}
                          style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)', height: '33px' }}
                        >
                          <option value="add">➕ 手動進貨/增加</option>
                          <option value="sub">➖ 損耗扣除/減少</option>
                          <option value="set">📝 盤點修正/重設</option>
                        </select>
                      </div>
                      
                      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>數量</label>
                        <input 
                          id="adj-qty-input"
                          type="number" 
                          step="0.01"
                          placeholder="輸入數量"
                          value={adjQty}
                          onChange={(e) => setAdjQty(e.target.value)}
                          style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                          required
                        />
                      </div>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>備註說明 (原因)</label>
                      <input 
                        type="text" 
                        placeholder="例如: 盤點誤差校正、毀損丟棄"
                        value={adjRemarks}
                        onChange={(e) => setAdjRemarks(e.target.value)}
                        style={{ padding: '6px 10px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                      />
                    </div>

                    <button type="submit" style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '4px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', cursor: 'pointer' }}>
                      💾 儲存異動紀錄
                    </button>
                  </form>

                  {/* Logs list */}
                  <div style={{
                    backgroundColor: 'var(--bg-body)',
                    border: '1px solid var(--border)',
                    borderRadius: '6px',
                    padding: '16px',
                    maxHeight: '260px',
                    overflowY: 'auto'
                  }}>
                    <h5 style={{ fontSize: '0.85rem', fontWeight: 'bold', margin: '0 0 10px 0', borderBottom: '1px solid var(--border)', paddingBottom: '6px' }}>
                      ⏳ 庫存歷史異動日誌 (聯動記錄)
                    </h5>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '0.75rem' }}>
                      {inventoryLogs.length === 0 ? (
                        <span style={{ color: 'var(--text-muted)', textAlign: 'center', padding: '10px 0' }}>暫無異動日誌</span>
                      ) : (
                        inventoryLogs.map(log => (
                          <div key={log.id} style={{ borderBottom: '1px dashed var(--border)', paddingBottom: '6px' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 'bold', marginBottom: '2px' }}>
                              <span>{log.itemName} ({log.type})</span>
                              <span style={{ color: log.change.startsWith('+') ? '#16a34a' : '#ef4444' }}>
                                {log.change} {log.unit}
                              </span>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-muted)', fontSize: '0.7rem' }}>
                              <span>{log.date} {log.time}</span>
                              <span>{log.remarks}</span>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 6. SUPPLY AVAILABILITY TAB (Unified Single-Pane Layout) */}
            {activeTab === 'supply' && (
              <div style={{ maxWidth: '800px', margin: '0 auto', backgroundColor: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: '8px', padding: '24px' }}>
                
                {/* Header Dropdown Control */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border)', paddingBottom: '16px', marginBottom: '20px' }}>
                  <h4 style={{ fontSize: '1rem', fontWeight: 'bold', margin: 0 }}>🍜 菜單品項與佐料供應管理</h4>
                  <select 
                    value={selectedManageType} 
                    onChange={(e) => {
                      const val = e.target.value;
                      setSelectedManageType(val);
                      if (val === 'add-new') {
                        setEditingItemId(null);
                        setProdName('');
                        setProdPrice('');
                        setProdDescription('');
                        setProdImage('');
                        setProdCustomization('mee-sua-standard');
                      } else if (val === 'add-condiment') {
                        setEditingCondimentName(null);
                        setNewCondimentFormName('');
                        setNewCondimentFormStatus(true);
                      }
                    }}
                    style={{
                      padding: '8px 14px',
                      fontSize: '0.85rem',
                      borderRadius: '6px',
                      border: '1px solid var(--border)',
                      backgroundColor: 'var(--bg-body)',
                      color: 'var(--text-main)',
                      cursor: 'pointer',
                      fontWeight: 'bold',
                      outline: 'none'
                    }}
                  >
                    <option value="general">🍜 一般麵線產品</option>
                    <option value="specialties">🔥 特色小菜產品</option>
                    <option value="condiments">🌿 前台佐料供應狀態</option>
                    <option value="add-new">➕ 新增自訂商品上架</option>
                    <option value="add-condiment">➕ 新增前台佐料上架</option>
                  </select>
                </div>

                {/* 1. LIST VIEW: GENERAL & SPECIALTIES ITEMS */}
                {(selectedManageType === 'general' || selectedManageType === 'specialties') && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    {menuItems
                      .filter(item => selectedManageType === 'general' ? item.category === 'mee-sua' : item.category === 'specialties')
                      .map(item => {
                        const isAvailable = item.customizations?.is_available !== false;
                        return (
                          <div key={item.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '16px', backgroundColor: 'var(--bg-body)', padding: '16px', borderRadius: '8px', border: '1px solid var(--border)' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                              <img 
                                src={item.image} 
                                alt="" 
                                style={{ width: '48px', height: '48px', borderRadius: '6px', objectFit: 'cover', border: '1px solid var(--border)' }}
                                onError={(e) => { e.target.src = item.category === 'mee-sua' ? '/images/taiwanese_mee_sua.jpg' : '/images/spicy_kimchi.jpg'; }}
                              />
                              <div>
                                <h5 style={{ fontSize: '0.9rem', fontWeight: 'bold', margin: '0 0 4px 0' }}>{item.name}</h5>
                                <div style={{ display: 'flex', gap: '12px', fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                                  <span>分類: {item.category === 'mee-sua' ? '🍜 一般產品' : '🔥 特色產品'}</span>
                                  <span>單價: <strong>NT$ {item.price}</strong></span>
                                  <span>客製: {item.customizations ? '📋 標準規格' : '🚫 僅選數量'}</span>
                                </div>
                              </div>
                            </div>

                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', cursor: 'pointer', userSelect: 'none', backgroundColor: 'var(--bg-card)', padding: '6px 12px', borderRadius: '20px', border: '1px solid var(--border)', fontSize: '0.75rem' }}>
                                <input 
                                  type="checkbox" 
                                  checked={isAvailable} 
                                  onChange={() => handleMenuItemToggle(item.id)}
                                  style={{ cursor: 'pointer', width: '13px', height: '13px', accentColor: 'var(--primary)' }}
                                />
                                <span>{isAvailable ? '🟢 上架供應中' : '🔴 已沽清下架'}</span>
                              </label>
                              <button 
                                onClick={() => {
                                  handleEditProductClick(item);
                                  setSelectedManageType('add-new');
                                }}
                                style={{ padding: '6px 10px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', cursor: 'pointer', fontWeight: 'bold' }}
                              >
                                ✏️ 編輯
                              </button>
                              <button 
                                onClick={() => handleDeleteProduct(item.id, item.name)}
                                style={{ padding: '6px 10px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid #ef4444', backgroundColor: 'transparent', color: '#ef4444', cursor: 'pointer', fontWeight: 'bold' }}
                              >
                                🗑️ 刪除
                              </button>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                )}

                {/* 2. LIST VIEW: FRONT CONDIMENTS */}
                {selectedManageType === 'condiments' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    {Object.entries(condimentsAvailability).map(([name, isAvailable]) => (
                      <div key={name} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '16px', backgroundColor: 'var(--bg-body)', padding: '16px', borderRadius: '8px', border: '1px solid var(--border)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                          <span style={{ fontSize: '1.2rem' }}>🌿</span>
                          <div>
                            <h5 style={{ fontSize: '0.9rem', fontWeight: 'bold', margin: 0 }}>{name}</h5>
                            <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>前台顧客自助佐料</span>
                          </div>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', cursor: 'pointer', userSelect: 'none', backgroundColor: 'var(--bg-card)', padding: '6px 12px', borderRadius: '20px', border: '1px solid var(--border)', fontSize: '0.75rem' }}>
                            <input 
                              type="checkbox" 
                              checked={isAvailable} 
                              onChange={() => handleCondimentToggle(name)}
                              style={{ cursor: 'pointer', width: '13px', height: '13px', accentColor: 'var(--primary)' }}
                            />
                            <span>{isAvailable ? '🟢 上架供應中' : '🔴 已沽清下架'}</span>
                          </label>
                          <button 
                            onClick={() => handleEditCondimentClick(name, isAvailable)}
                            style={{ padding: '6px 10px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', cursor: 'pointer', fontWeight: 'bold' }}
                          >
                            ✏️ 編輯
                          </button>
                          <button 
                            onClick={() => handleDeleteCondiment(name)}
                            style={{ padding: '6px 10px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid #ef4444', backgroundColor: 'transparent', color: '#ef4444', cursor: 'pointer', fontWeight: 'bold' }}
                          >
                            🗑️ 刪除
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* 3. FORM VIEW: ADD / EDIT MENU ITEM */}
                {selectedManageType === 'add-new' && (
                  <form onSubmit={handleProductSubmit} style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '16px',
                    maxWidth: '600px',
                    margin: '0 auto'
                  }}>
                    <h5 style={{ fontSize: '0.95rem', fontWeight: 'bold', margin: 0, borderBottom: '1px solid var(--border)', paddingBottom: '8px' }}>
                      {editingItemId ? '✏️ 編輯單品資訊' : '➕ 上架自訂新商品'}
                    </h5>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>商品名稱 *</label>
                      <input 
                        type="text" 
                        value={prodName} 
                        onChange={(e) => setProdName(e.target.value)} 
                        placeholder="例：招牌花枝羹" 
                        required 
                        style={{ padding: '8px 12px', fontSize: '0.85rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)' }}
                      />
                    </div>

                    <div style={{ display: 'flex', gap: '12px' }}>
                      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>商品分類</label>
                        <select 
                          value={prodCategory} 
                          onChange={(e) => setProdCategory(e.target.value)}
                          style={{ padding: '8px 12px', fontSize: '0.85rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)', height: '37px' }}
                        >
                          <option value="mee-sua">🍜 招牌麵線</option>
                          <option value="specialties">🔥 特色產品</option>
                        </select>
                      </div>
                      
                      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                        <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>商品單價 (元) *</label>
                        <input 
                          type="number" 
                          value={prodPrice} 
                          onChange={(e) => setProdPrice(e.target.value)} 
                          placeholder="55" 
                          required 
                          style={{ padding: '8px 12px', fontSize: '0.85rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)' }}
                        />
                      </div>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>規格客製方案</label>
                      <select 
                        value={prodCustomization} 
                        onChange={(e) => setProdCustomization(e.target.value)}
                        style={{ padding: '8px 12px', fontSize: '0.85rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)', height: '37px' }}
                      >
                        <option value="mee-sua-standard">📋 一般麵線客製（大/小碗、加料、佐料）</option>
                        <option value="none">🚫 僅選數量（無客製項目，如小菜飲品）</option>
                      </select>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>商品描述 (選填)</label>
                      <textarea 
                        value={prodDescription} 
                        onChange={(e) => setProdDescription(e.target.value)} 
                        placeholder="例：軟Ｑ鮮甜 of 魷魚花枝羹，佐麵線更是絕配。" 
                        rows={2}
                        style={{ padding: '8px 12px', fontSize: '0.85rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)', resize: 'none' }}
                      />
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>商品圖片網址 (選填)</label>
                      <input 
                        type="text" 
                        value={prodImage} 
                        onChange={(e) => setProdImage(e.target.value)} 
                        placeholder="留空將自動匹配預設圖片" 
                        style={{ padding: '8px 12px', fontSize: '0.85rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)' }}
                      />
                    </div>

                    <div style={{ display: 'flex', gap: '12px', justifyContent: 'flex-end', marginTop: '12px', borderTop: '1px solid var(--border)', paddingTop: '16px' }}>
                      <button 
                        type="button" 
                        onClick={() => {
                          handleCancelEdit();
                          setSelectedManageType(prodCategory === 'mee-sua' ? 'general' : 'specialties');
                        }}
                        style={{ padding: '10px 20px', fontSize: '0.85rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)', cursor: 'pointer', fontWeight: 'bold' }}
                      >
                        ❌ 取消並返回
                      </button>
                      <button 
                        type="submit" 
                        style={{ padding: '10px 24px', fontSize: '0.85rem', borderRadius: '4px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', cursor: 'pointer' }}
                      >
                        {editingItemId ? '💾 儲存修改' : '➕ 上架商品'}
                      </button>
                    </div>
                  </form>
                )}

                {/* 4. FORM VIEW: ADD / EDIT CONDIMENT */}
                {selectedManageType === 'add-condiment' && (
                  <form onSubmit={handleCondimentFormSubmit} style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '16px',
                    maxWidth: '600px',
                    margin: '0 auto'
                  }}>
                    <h5 style={{ fontSize: '0.95rem', fontWeight: 'bold', margin: 0, borderBottom: '1px solid var(--border)', paddingBottom: '8px' }}>
                      {editingCondimentName ? '✏️ 編輯前台佐料' : '➕ 新增前台佐料'}
                    </h5>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>佐料名稱 *</label>
                      <input 
                        type="text" 
                        value={newCondimentFormName} 
                        onChange={(e) => setNewCondimentFormName(e.target.value)} 
                        placeholder="例：特製辣油" 
                        required 
                        style={{ padding: '8px 12px', fontSize: '0.85rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)' }}
                      />
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                      <label style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>預設供應狀態</label>
                      <select 
                        value={newCondimentFormStatus ? 'true' : 'false'} 
                        onChange={(e) => setNewCondimentFormStatus(e.target.value === 'true')}
                        style={{ padding: '8px 12px', fontSize: '0.85rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-body)', height: '37px' }}
                      >
                        <option value="true">🟢 正常供應中</option>
                        <option value="false">🔴 已沽清下架</option>
                      </select>
                    </div>

                    <div style={{ display: 'flex', gap: '12px', justifyContent: 'flex-end', marginTop: '12px', borderTop: '1px solid var(--border)', paddingTop: '16px' }}>
                      <button 
                        type="button" 
                        onClick={() => {
                          setSelectedManageType('condiments');
                          setEditingCondimentName(null);
                        }}
                        style={{ padding: '10px 20px', fontSize: '0.85rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)', cursor: 'pointer', fontWeight: 'bold' }}
                      >
                        ❌ 取消並返回
                      </button>
                      <button 
                        type="submit" 
                        style={{ padding: '10px 24px', fontSize: '0.85rem', borderRadius: '4px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', cursor: 'pointer' }}
                      >
                        {editingCondimentName ? '💾 儲存修改' : '➕ 上架佐料'}
                      </button>
                    </div>
                  </form>
                )}

              </div>
            )}

            {/* 8. INGREDIENT COST & SALES CROSS-ANALYSIS TAB (📊 食材成本與銷量分析 - 支援自訂日期區間) */}
            {activeTab === 'cost_analysis' && (() => {
              const todayStr = getTodayLocalDate();
              const startStr = costAnalysisStartDate || '2026-07-23';
              const endStr = costAnalysisEndDate || todayStr;

              const applyPreset = (preset) => {
                setCostAnalysisPreset(preset);
                const now = new Date();
                const y = now.getFullYear();
                const m = now.getMonth(); // 0-indexed
                const pad = (n) => String(n).padStart(2, '0');
                if (preset === 'all') {
                  setCostAnalysisStartDate('2026-07-23');
                  setCostAnalysisEndDate(todayStr);
                } else if (preset === 'thisMonth') {
                  setCostAnalysisStartDate(`${y}-${pad(m + 1)}-01`);
                  setCostAnalysisEndDate(todayStr);
                } else if (preset === 'lastMonth') {
                  const firstLast = new Date(y, m - 1, 1);
                  const endLast = new Date(y, m, 0);
                  setCostAnalysisStartDate(`${firstLast.getFullYear()}-${pad(firstLast.getMonth() + 1)}-01`);
                  setCostAnalysisEndDate(`${endLast.getFullYear()}-${pad(endLast.getMonth() + 1)}-${pad(endLast.getDate())}`);
                } else if (preset === 'augOct') {
                  setCostAnalysisStartDate('2026-08-01');
                  setCostAnalysisEndDate('2026-10-31');
                } else if (preset === '30days') {
                  const d30 = new Date(now.getTime() - 29 * 86400000);
                  setCostAnalysisStartDate(d30.toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }));
                  setCostAnalysisEndDate(todayStr);
                } else if (preset === '90days') {
                  const d90 = new Date(now.getTime() - 89 * 86400000);
                  setCostAnalysisStartDate(d90.toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }));
                  setCostAnalysisEndDate(todayStr);
                }
              };

              // Calculate exact days & equivalent months in range
              const startMs = new Date(`${startStr}T00:00:00+08:00`).getTime();
              const endMs = new Date(`${endStr}T23:59:59+08:00`).getTime();
              const diffDays = Math.max(1, Math.round((endMs - startMs) / 86400000));
              let monthsInPeriod = Math.max(0.1, diffDays / 30.4375);
              if (costAnalysisPreset === 'augOct' || (startStr === '2026-08-01' && endStr === '2026-10-31')) {
                monthsInPeriod = 3.0;
              } else if (costAnalysisPreset === 'lastMonth') {
                monthsInPeriod = 1.0;
              }

              // Inventory lookup map
              const invLookup = {};
              (inventory || []).forEach(it => {
                if (it && it.name) invLookup[it.name.trim()] = it;
              });

              // Standard unit costs per pack/unit for remaining stock value calculation
              const unitCostEstimateMap = {
                '調味粉(三包)': 200,
                '紅麵線': 500,
                '大腸': 240,
                '小腸': 140,
                '豬肚': 140,
                '花枝羹': 600,
                '肉羹': 650,
                '貢丸': 600,
                '泡菜': 125,
                '蚵仔': 130,
                '肉包': 15,
                '鮮肉包(10顆)': 150,
                '皮蛋': 10,
                '香菜': 65,
                '醋': 150,
                '大紙碗': 140
              };

              // 1. Filter Purchases in range
              const rangePurchases = (purchases || []).filter(p => {
                if (!p || p.status === 'cancelled' || p.status === 'deleted') return false;
                const d = (p.date || '').slice(0, 10);
                return d >= startStr && d <= endStr;
              });

              const itemMap = {};
              const monthlySummaryMap = {};
              let totalPurchaseCost = 0;

              rangePurchases.forEach(p => {
                const name = String(p.itemName || p.item_name || '未知品項').trim();
                const cost = Number(p.cost) || 0;
                const d = (p.date || '').slice(0, 10);
                const m = d.slice(0, 7) || '未知';
                const qStr = String(p.quantity || p.qty || '1');
                const qMatch = qStr.match(/(\d+(\.\d+)?)/);
                const qNum = qMatch ? parseFloat(qMatch[1]) : (qStr.includes('一') ? 1 : 1);

                totalPurchaseCost += cost;

                if (!itemMap[name]) {
                  itemMap[name] = {
                    name,
                    totalCost: 0,
                    totalQtyNum: 0,
                    count: 0,
                    months: {},
                    records: [],
                    latestUnitText: qStr,
                    latestCost: cost
                  };
                }
                itemMap[name].totalCost += cost;
                itemMap[name].totalQtyNum += qNum;
                itemMap[name].count += 1;
                itemMap[name].months[m] = (itemMap[name].months[m] || 0) + cost;
                itemMap[name].records.push({
                  date: d,
                  vendor: p.vendor || '其他',
                  quantity: qStr,
                  cost
                });

                if (!monthlySummaryMap[m]) {
                  monthlySummaryMap[m] = { month: m, orders: 0, bowls: 0, largeBowls: 0, smallBowls: 0, revenue: 0, purchases: 0, chStore: 0, chUber: 0, chPanda: 0 };
                }
                monthlySummaryMap[m].purchases += cost;
              });

              // 2. Filter Valid Orders in range
              const rangeOrders = (orders || []).filter(o => {
                if (!o || ['deleted', 'cancelled', 'refunded', 'void'].includes(o.status)) return false;
                const rawTs = o.timestamp || o.created_at;
                if (!rawTs) return false;
                let dStr = '';
                try {
                  dStr = new Date(rawTs).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
                } catch (e) {
                  dStr = String(rawTs).slice(0, 10);
                }
                return dStr >= startStr && dStr <= endStr;
              });

              let totalSalesRevenue = 0;
              let totalNoodleBowls = 0;
              let totalLargeBowls = 0;
              let totalSmallBowls = 0;

              let bunSingleQty = 0;
              let bunSingleRev = 0;
              let bunUpgradeQty = 0;
              let bunUpgradeRev = 0;
              let bunBulkPacks = 0;
              let bunBulkRev = 0;
              let bunDeliveryComboQty = 0;

              let addonIntestineCnt = 0;
              let addonSquidCnt = 0;
              let addonOysterCnt = 0;
              let addonPorkBellyCnt = 0;
              let addonPorkGengCnt = 0;
              let addonMeatballCnt = 0;
              let addonCenturyEggCnt = 0;

              let kimchiSoldQty = 0;
              let kimchiSoldRev = 0;

              const familyStats = {
                '綜合麵線': { name: '綜合麵線 (含套餐)', qty: 0, large: 0, small: 0, revenue: 0, estUnitBaseCost: 11.5, estUnitToppingCost: 16.5, note: '含雙腸、肉羹、花枝羹、豬肚、貢丸' },
                '蚵仔麵線': { name: '蚵仔麵線', qty: 0, large: 0, small: 0, revenue: 0, estUnitBaseCost: 11.5, estUnitToppingCost: 20.1, note: '店內第二暢銷，鮮蚵成本佔比較高' },
                '雙腸麵線': { name: '雙腸麵線', qty: 0, large: 0, small: 0, revenue: 0, estUnitBaseCost: 11.5, estUnitToppingCost: 14.5, note: '大腸+小腸雙拼，點大碗比例逾70%' },
                '清麵線': { name: '清麵線', qty: 0, large: 0, small: 0, revenue: 0, estUnitBaseCost: 11.5, estUnitToppingCost: 0, note: '純湯底紅麵線，全店毛利率最高' },
                '肉羹麵線': { name: '肉羹麵線', qty: 0, large: 0, small: 0, revenue: 0, estUnitBaseCost: 11.5, estUnitToppingCost: 13.0, note: '手作肉羹配料' },
                '花枝羹麵線': { name: '花枝羹麵線', qty: 0, large: 0, small: 0, revenue: 0, estUnitBaseCost: 11.5, estUnitToppingCost: 12.5, note: '10月起改市場採購($600/包)成本降17%' },
                '豬肚麵線': { name: '豬肚麵線', qty: 0, large: 0, small: 0, revenue: 0, estUnitBaseCost: 11.5, estUnitToppingCost: 12.0, note: '鮮美滷豬肚' },
                '貢丸麵線': { name: '貢丸麵線', qty: 0, large: 0, small: 0, revenue: 0, estUnitBaseCost: 11.5, estUnitToppingCost: 12.0, note: '貢丸亦大量使用於綜合麵線中' }
              };

              rangeOrders.forEach(o => {
                const rawTs = o.timestamp || o.created_at;
                let dStr = '';
                try {
                  dStr = new Date(rawTs).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
                } catch (e) {
                  dStr = String(rawTs).slice(0, 10);
                }
                const m = dStr.slice(0, 7) || '未知';
                const ordTotal = Number(o.total) || 0;
                totalSalesRevenue += ordTotal;

                if (!monthlySummaryMap[m]) {
                  monthlySummaryMap[m] = { month: m, orders: 0, bowls: 0, largeBowls: 0, smallBowls: 0, revenue: 0, purchases: 0, chStore: 0, chUber: 0, chPanda: 0 };
                }
                monthlySummaryMap[m].orders += 1;
                monthlySummaryMap[m].revenue += ordTotal;

                const onum = String(o.orderNumber || o.order_number || '').toLowerCase();
                const otype = String(o.type || '').toLowerCase();
                const tnum = String(o.tableNumber || o.table_number || '').toLowerCase();
                if (onum.includes('uber') || otype.includes('uber') || tnum.includes('uber')) {
                  monthlySummaryMap[m].chUber += ordTotal;
                } else if (onum.includes('fp') || onum.includes('panda') || otype.includes('panda') || tnum.includes('panda')) {
                  monthlySummaryMap[m].chPanda += ordTotal;
                } else {
                  monthlySummaryMap[m].chStore += ordTotal;
                }

                const itemsList = Array.isArray(o.items) ? o.items : (o.items?.cart || o.items?.items || []);
                itemsList.forEach(it => {
                  if (!it) return;
                  const name = String(it.name || '').trim();
                  const qty = Number(it.quantity || it.qty) || 1;
                  const price = Number(it.totalPrice) || ((Number(it.price) || 0) * qty);
                  const specs = Array.isArray(it.specs) ? it.specs : (typeof it.specs === 'string' ? [it.specs] : []);
                  const specsStr = specs.join(' ') + ' ' + JSON.stringify(it.upgradeCombo || '');

                  // Track Addons in specs
                  if (specsStr.includes('雙腸') || specsStr.includes('大腸') || specsStr.includes('小腸')) addonIntestineCnt += qty;
                  if (specsStr.includes('花枝')) addonSquidCnt += qty;
                  if (specsStr.includes('蚵仔')) addonOysterCnt += qty;
                  if (specsStr.includes('豬肚')) addonPorkBellyCnt += qty;
                  if (specsStr.includes('肉羹')) addonPorkGengCnt += qty;
                  if (specsStr.includes('貢丸')) addonMeatballCnt += qty;
                  if (specsStr.includes('皮蛋')) addonCenturyEggCnt += qty;

                  // Track Standalone Kimchi Sales (單獨販售之泡菜/辣泡菜，不含麵線)
                  if (name.includes('泡菜') && !name.includes('麵線')) {
                    kimchiSoldQty += qty;
                    kimchiSoldRev += price;
                  }

                  const isLarge = name.includes('大') || specsStr.includes('大碗') || name.includes('大份');

                  // Track Noodles
                  if (name.includes('麵線')) {
                    totalNoodleBowls += qty;
                    monthlySummaryMap[m].bowls += qty;
                    if (isLarge) {
                      totalLargeBowls += qty;
                      monthlySummaryMap[m].largeBowls += qty;
                    } else {
                      totalSmallBowls += qty;
                      monthlySummaryMap[m].smallBowls += qty;
                    }

                    let famKey = null;
                    if (name.includes('綜合麵線')) famKey = '綜合麵線';
                    else if (name.includes('蚵仔麵線')) famKey = '蚵仔麵線';
                    else if (name.includes('雙腸麵線')) famKey = '雙腸麵線';
                    else if (name.includes('清麵線')) famKey = '清麵線';
                    else if (name.includes('肉羹麵線')) famKey = '肉羹麵線';
                    else if (name.includes('花枝羹麵線')) famKey = '花枝羹麵線';
                    else if (name.includes('豬肚麵線')) famKey = '豬肚麵線';
                    else if (name.includes('貢丸麵線')) famKey = '貢丸麵線';

                    if (famKey && familyStats[famKey]) {
                      familyStats[famKey].qty += qty;
                      if (isLarge) familyStats[famKey].large += qty;
                      else familyStats[famKey].small += qty;
                      familyStats[famKey].revenue += price;
                    }
                  }

                  // Track Meat Buns
                  if (name.includes('肉包(量販包)')) {
                    bunBulkPacks += qty;
                    bunBulkRev += price;
                  } else if ((name === '肉包' || name.endsWith('肉包')) && !name.includes('麵線')) {
                    bunSingleQty += qty;
                    bunSingleRev += price;
                  } else if ((name.includes('肉包') || name.includes('鮮肉包')) && name.includes('麵線')) {
                    bunDeliveryComboQty += qty;
                  }

                  if (!name.includes('肉包') && (specsStr.includes('肉包') || specsStr.includes('包子'))) {
                    const mult = (specsStr.includes('2顆') || specsStr.includes('兩顆')) ? 2 : 1;
                    bunUpgradeQty += qty * mult;
                    bunUpgradeRev += qty * (mult === 2 ? 35 : 20);
                  }
                });
              });

              const totalBunsSold = bunSingleQty + (bunBulkPacks * 10) + bunUpgradeQty + bunDeliveryComboQty;
              const totalBunsEstimatedRev = bunSingleRev + bunBulkRev + bunUpgradeRev + (bunDeliveryComboQty * 25);

              // Helper to get purchase stats for an item name
              const getItemStat = (key) => itemMap[key] || { name: key, totalCost: 0, totalQtyNum: 0, count: 0, months: {}, records: [] };

              const largeIntestineStat = getItemStat('大腸');
              const smallIntestineStat = getItemStat('小腸');
              const doubleIntestineCost = largeIntestineStat.totalCost + smallIntestineStat.totalCost;
              const doubleIntestineQty = largeIntestineStat.totalQtyNum + smallIntestineStat.totalQtyNum;
              const doubleIntestineBowlsUsed = familyStats['綜合麵線'].qty + familyStats['雙腸麵線'].qty + addonIntestineCnt;

              const squidStat = getItemStat('花枝羹');
              const squidBowlsUsed = familyStats['綜合麵線'].qty + familyStats['花枝羹麵線'].qty + addonSquidCnt;

              const oysterStat = getItemStat('蚵仔');
              const oysterBowlsUsed = familyStats['蚵仔麵線'].qty + addonOysterCnt;

              const powderStat = getItemStat('調味粉(三包)');
              const redNoodleStat = getItemStat('紅麵線');
              const baseSoupNoodleCost = powderStat.totalCost + redNoodleStat.totalCost;
              const powderPurchasedSets = powderStat.totalQtyNum;
              const redNoodlePurchasedPacks = redNoodleStat.totalQtyNum;
              const bowlsPerPowderSet = (totalNoodleBowls > 0 && powderPurchasedSets > 0) ? (totalNoodleBowls / powderPurchasedSets) : 0;
              const bowlsPerRedNoodlePack = (totalNoodleBowls > 0 && redNoodlePurchasedPacks > 0) ? (totalNoodleBowls / redNoodlePurchasedPacks) : 0;
              const powderCostPerBowl = totalNoodleBowls > 0 ? (powderStat.totalCost / totalNoodleBowls) : 0;
              const redNoodleCostPerBowl = totalNoodleBowls > 0 ? (redNoodleStat.totalCost / totalNoodleBowls) : 0;
              const baseSoupNoodleCostPerBowl = powderCostPerBowl + redNoodleCostPerBowl;

              const bunPurchaseStat = getItemStat('鮮肉包(10顆)');
              const kimchiStat = getItemStat('泡菜');
              const kimchiUnitCost = kimchiStat.totalQtyNum > 0 ? (kimchiStat.totalCost / kimchiStat.totalQtyNum) : 125;
              const kimchiRetailPacks = kimchiSoldQty;
              const kimchiRetailCost = Math.min(kimchiStat.totalCost, Math.round(kimchiRetailPacks * kimchiUnitCost));
              const kimchiForNoodlesPacks = Math.max(0, kimchiStat.totalQtyNum - kimchiRetailPacks);
              const kimchiForNoodlesCost = Math.max(0, kimchiStat.totalCost - kimchiRetailCost);

              const condimentsCost = getItemStat('香菜').totalCost + getItemStat('大蒜').totalCost + getItemStat('蒜末').totalCost + getItemStat('醋').totalCost;

              const grossProfitInRange = totalSalesRevenue - totalPurchaseCost;
              const bookCostRatio = totalSalesRevenue > 0 ? (totalPurchaseCost / totalSalesRevenue * 100) : 0;
              const avgRevenuePerBowl = totalNoodleBowls > 0 ? (totalSalesRevenue / totalNoodleBowls) : 0;
              const avgPurchaseCostPerBowl = totalNoodleBowls > 0 ? (totalPurchaseCost / totalNoodleBowls) : 0;

              const sortedItemsList = Object.values(itemMap)
                .filter(it => !costItemSearch.trim() || it.name.toLowerCase().includes(costItemSearch.trim().toLowerCase()))
                .sort((a, b) => b.totalCost - a.totalCost);

              const sortedMonths = Object.values(monthlySummaryMap).sort((a, b) => a.month.localeCompare(b.month));

              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                  {/* HEADER & DATE RANGE FILTER BAR */}
                  <div style={{
                    backgroundColor: 'var(--bg-body)',
                    border: '1px solid var(--border)',
                    borderRadius: '10px',
                    padding: '16px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '14px'
                  }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '12px' }}>
                      <div>
                        <h4 style={{ fontSize: '1.05rem', fontWeight: '900', margin: '0 0 4px 0', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          📊 食材進貨成本、月均花費與銷售毛利交叉分析報告
                          <span style={{ fontSize: '0.72rem', padding: '2px 8px', borderRadius: '12px', backgroundColor: 'rgba(16, 185, 129, 0.15)', color: '#10b981', fontWeight: 'bold' }}>
                            依區間進貨量精準估算・省流量
                          </span>
                          {isLoadingMoreOrders ? (
                            <span style={{ fontSize: '0.72rem', padding: '2px 8px', borderRadius: '12px', backgroundColor: 'rgba(245, 158, 11, 0.15)', color: '#f59e0b', fontWeight: 'bold' }}>
                              ⏳ 正在按需載入區間歷史訂單...
                            </span>
                          ) : !isAllHistoryLoaded && oldestLoadedOrderDate ? (
                            <span style={{ fontSize: '0.72rem', padding: '2px 8px', borderRadius: '12px', backgroundColor: 'rgba(59, 130, 246, 0.12)', color: '#3b82f6', fontWeight: 'bold' }}>
                              ⚡ 目前已載入：{oldestLoadedOrderDate} ~ 今日 ({orders.length}筆)
                            </span>
                          ) : (
                            <span style={{ fontSize: '0.72rem', padding: '2px 8px', borderRadius: '12px', backgroundColor: 'rgba(16, 185, 129, 0.12)', color: '#10b981', fontWeight: 'bold' }}>
                              ✅ 已載入全期歷史 ({orders.length}筆)
                            </span>
                          )}
                        </h4>
                        <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', margin: 0 }}>
                          自由選擇任何日期區間，系統直接根據「實際進貨數量與進貨金額」與「訂單銷售碗數」交叉估算雙腸、花枝羹、蚵仔、湯底、肉包之產能與每碗分攤成本。
                        </p>
                      </div>

                      {/* Custom Date Pickers */}
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', backgroundColor: 'var(--bg-card)', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)' }}>
                        <span style={{ fontSize: '0.78rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>📅 自訂區間：</span>
                        <input
                          type="date"
                          value={startStr}
                          onChange={(e) => {
                            setCostAnalysisPreset('custom');
                            setCostAnalysisStartDate(e.target.value);
                          }}
                          style={{ padding: '5px 8px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)', fontWeight: 'bold' }}
                        />
                        <span style={{ fontWeight: 'bold', color: 'var(--text-muted)' }}>～</span>
                        <input
                          type="date"
                          value={endStr}
                          onChange={(e) => {
                            setCostAnalysisPreset('custom');
                            setCostAnalysisEndDate(e.target.value);
                          }}
                          style={{ padding: '5px 8px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)', fontWeight: 'bold' }}
                        />
                        <span style={{ fontSize: '0.75rem', color: '#10b981', fontWeight: 'bold', marginLeft: '4px' }}>
                          ({diffDays} 天 / 折算 {monthsInPeriod.toFixed(2)} 個月)
                        </span>
                      </div>
                    </div>

                    {/* Quick Preset Buttons */}
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                      <span style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>⚡ 快速切換區間：</span>
                      {[
                        { id: 'all', label: '🔥 開業至今全期 (7/23~今日)' },
                        { id: 'augOct', label: '📊 8~10月 (三個完整營運月)' },
                        { id: 'thisMonth', label: '🗓️ 本月累計' },
                        { id: 'lastMonth', label: '⏮️ 上個月 (10月)' },
                        { id: '30days', label: '⏳ 近 30 天' },
                        { id: '90days', label: '⏳ 近 90 天' }
                      ].map(btn => (
                        <button
                          key={btn.id}
                          type="button"
                          onClick={() => applyPreset(btn.id)}
                          style={{
                            padding: '5px 12px',
                            fontSize: '0.76rem',
                            fontWeight: 'bold',
                            borderRadius: '16px',
                            border: costAnalysisPreset === btn.id ? '1.5px solid #10b981' : '1px solid var(--border)',
                            backgroundColor: costAnalysisPreset === btn.id ? 'rgba(16, 185, 129, 0.15)' : 'var(--bg-card)',
                            color: costAnalysisPreset === btn.id ? '#10b981' : 'var(--text-main)',
                            cursor: 'pointer'
                          }}
                        >
                          {btn.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* SECTION 1: TOP KPI OVERVIEW CARDS */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
                    <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '14px' }}>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>💰 區間總營業額 ({rangeOrders.length.toLocaleString()} 單)</div>
                      <div style={{ fontSize: '1.45rem', fontWeight: '900', color: 'var(--primary)', margin: '4px 0' }}>
                        NT$ {Math.round(totalSalesRevenue).toLocaleString()}
                      </div>
                      <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                        折算月均營收：<strong style={{ color: 'var(--text-main)' }}>NT$ {Math.round(totalSalesRevenue / monthsInPeriod).toLocaleString()} / 月</strong>
                      </div>
                      <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                        售出麵線：<strong style={{ color: 'var(--text-main)' }}>{totalNoodleBowls.toLocaleString()} 碗</strong> (大:{totalLargeBowls} / 小:{totalSmallBowls})
                      </div>
                    </div>

                    <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '14px' }}>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>🛒 區間進貨總支出 ({rangePurchases.length} 筆)</div>
                      <div style={{ fontSize: '1.45rem', fontWeight: '900', color: '#ef4444', margin: '4px 0' }}>
                        NT$ {Math.round(totalPurchaseCost).toLocaleString()}
                      </div>
                      <div>
                        <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                          折算月均進貨：<strong style={{ color: '#ef4444' }}>NT$ {Math.round(totalPurchaseCost / monthsInPeriod).toLocaleString()} / 月</strong>
                        </div>
                        <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                          進貨佔營收比：<strong>{bookCostRatio.toFixed(1)}%</strong> {kimchiRetailCost > 0 ? `(含單售泡菜成本 $${kimchiRetailCost})` : ''}
                        </div>
                      </div>
                    </div>

                    <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid rgba(16, 185, 129, 0.35)', borderRadius: '10px', padding: '14px' }}>
                      <div style={{ fontSize: '0.75rem', color: '#10b981', fontWeight: 'bold' }}>📊 區間食材毛利（依進貨金額核算）</div>
                      <div style={{ fontSize: '1.45rem', fontWeight: '900', color: grossProfitInRange >= 0 ? '#10b981' : '#ef4444', margin: '4px 0' }}>
                        {grossProfitInRange >= 0 ? '+' : ''}NT$ {Math.round(grossProfitInRange).toLocaleString()}
                      </div>
                      <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                        折算月均食材毛利：<strong style={{ color: '#10b981' }}>NT$ {Math.round(grossProfitInRange / monthsInPeriod).toLocaleString()} / 月</strong>
                      </div>
                      <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                        進貨食材成本率：<strong style={{ color: '#10b981' }}>{bookCostRatio.toFixed(1)}%</strong> (食材毛利率 <strong>{(100 - bookCostRatio).toFixed(1)}%</strong>)
                      </div>
                    </div>

                    <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '14px' }}>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>🍲 湯底產能與單碗基礎成本 (依進貨量估算)</div>
                      <div style={{ fontSize: '1.45rem', fontWeight: '900', color: '#3b82f6', margin: '4px 0' }}>
                        {bowlsPerPowderSet > 0 ? `${bowlsPerPowderSet.toFixed(1)} 碗 / 套調味粉` : (bowlsPerRedNoodlePack > 0 ? `${bowlsPerRedNoodlePack.toFixed(1)} 碗 / 包紅麵線` : '區間無進貨紀錄')}
                      </div>
                      <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                        區間進貨量：<strong>調味粉 {powderPurchasedSets} 套</strong> + <strong>紅麵線 {redNoodlePurchasedPacks} 包</strong>
                        {bowlsPerRedNoodlePack > 0 ? ` (${bowlsPerRedNoodlePack.toFixed(1)}碗/包)` : ''}
                      </div>
                      <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                        每碗基礎湯麵成本：<strong>NT$ {baseSoupNoodleCostPerBowl.toFixed(2)} / 碗</strong> (粉 ${powderCostPerBowl.toFixed(2)} + 麵 ${redNoodleCostPerBowl.toFixed(2)})
                      </div>
                    </div>
                  </div>

                  {/* SECTION 2: 6 CORE INGREDIENT SPOTLIGHT CARDS (雙腸、花枝羹、蚵仔、湯底麵線、鮮肉包、泡菜佐料) */}
                  <div>
                    <h5 style={{ fontSize: '0.95rem', fontWeight: '900', margin: '0 0 10px 0', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '6px' }}>
                      🎯 核心食材組合點名深度剖析（依區間進貨數量、進貨總額、月均花費與銷售碗數交叉估算）
                    </h5>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: '14px' }}>
                      {/* Card 1: 雙腸 (大腸 + 小腸) */}
                      <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong style={{ fontSize: '0.95rem', color: 'var(--primary)' }}>① 【雙腸組合（大腸 + 小腸）】</strong>
                          <span style={{ fontSize: '0.72rem', padding: '2px 8px', borderRadius: '10px', backgroundColor: 'rgba(234, 88, 12, 0.12)', color: 'var(--primary)', fontWeight: 'bold' }}>
                            佔總進貨 {totalPurchaseCost > 0 ? (doubleIntestineCost / totalPurchaseCost * 100).toFixed(1) : 0}%
                          </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', backgroundColor: 'var(--bg-card)', padding: '10px', borderRadius: '8px', border: '1px solid var(--border)', fontSize: '0.78rem' }}>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>區間進貨總花費</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: 'var(--text-main)' }}>NT$ {doubleIntestineCost.toLocaleString()}</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              大腸 ${largeIntestineStat.totalCost.toLocaleString()} + 小腸 ${smallIntestineStat.totalCost.toLocaleString()}
                            </div>
                          </div>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>折算平均每月進貨</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: '#ea580c' }}>NT$ {Math.round(doubleIntestineCost / monthsInPeriod).toLocaleString()} / 月</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              大腸 ${Math.round(largeIntestineStat.totalCost / monthsInPeriod).toLocaleString()} + 小腸 ${Math.round(smallIntestineStat.totalCost / monthsInPeriod).toLocaleString()}
                            </div>
                          </div>
                        </div>
                        <div style={{ fontSize: '0.76rem', color: 'var(--text-main)', lineHeight: '1.5' }}>
                          <div>📦 <strong>區間進貨總數量</strong>：大腸 <strong>{largeIntestineStat.totalQtyNum} 包/斤</strong> ({largeIntestineStat.count}次) + 小腸 <strong>{smallIntestineStat.totalQtyNum} 包/斤</strong> ({smallIntestineStat.count}次) ＝ 共 <strong>{doubleIntestineQty} 包/斤</strong> (月均 <strong>{(doubleIntestineQty / monthsInPeriod).toFixed(1)} 包/月</strong>)</div>
                          <div>🍜 <strong>銷售連動</strong>：雙腸麵線 <strong>{familyStats['雙腸麵線'].qty} 碗</strong> (${Math.round(familyStats['雙腸麵線'].revenue).toLocaleString()}) + 綜合麵線 <strong>{familyStats['綜合麵線'].qty} 碗</strong> + 單點加雙腸 <strong>{addonIntestineCnt} 次</strong> = 共 <strong>{doubleIntestineBowlsUsed} 碗</strong>使用</div>
                          <div>💡 <strong>依進貨量估算產能與每碗成本</strong>：平均每碗雙腸成本約 <strong style={{ color: '#ea580c' }}>NT$ {doubleIntestineBowlsUsed > 0 ? (doubleIntestineCost / doubleIntestineBowlsUsed).toFixed(2) : '0'} / 碗</strong> {doubleIntestineQty > 0 ? `(每包/斤雙腸平均供應 ${(doubleIntestineBowlsUsed / doubleIntestineQty).toFixed(1)} 碗)` : ''}</div>
                        </div>
                      </div>

                      {/* Card 2: 花枝 (花枝羹) */}
                      <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong style={{ fontSize: '0.95rem', color: '#0ea5e9' }}>② 【花枝（花枝羹）】</strong>
                          <span style={{ fontSize: '0.72rem', padding: '2px 8px', borderRadius: '10px', backgroundColor: 'rgba(14, 165, 233, 0.12)', color: '#0ea5e9', fontWeight: 'bold' }}>
                            佔總進貨 {totalPurchaseCost > 0 ? (squidStat.totalCost / totalPurchaseCost * 100).toFixed(1) : 0}%
                          </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', backgroundColor: 'var(--bg-card)', padding: '10px', borderRadius: '8px', border: '1px solid var(--border)', fontSize: '0.78rem' }}>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>區間進貨總花費</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: 'var(--text-main)' }}>NT$ {squidStat.totalCost.toLocaleString()}</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              共進貨 {squidStat.count} 次 (累計數量 {squidStat.totalQtyNum} 包)
                            </div>
                          </div>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>折算平均每月進貨</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: '#0ea5e9' }}>NT$ {Math.round(squidStat.totalCost / monthsInPeriod).toLocaleString()} / 月</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              月均進貨 {(squidStat.totalQtyNum / monthsInPeriod).toFixed(1)} 包/月 ($600/包)
                            </div>
                          </div>
                        </div>
                        <div style={{ fontSize: '0.76rem', color: 'var(--text-main)', lineHeight: '1.5' }}>
                          <div>📦 <strong>區間進貨與產能估算</strong>：共進貨 <strong>{squidStat.totalQtyNum} 包</strong> {squidStat.totalQtyNum > 0 ? `，平均每包花枝羹可供應 ${(squidBowlsUsed / squidStat.totalQtyNum).toFixed(1)} 碗使用` : ''}</div>
                          <div>🍜 <strong>銷售連動</strong>：花枝羹麵線 <strong>{familyStats['花枝羹麵線'].qty} 碗</strong> (營收 ${Math.round(familyStats['花枝羹麵線'].revenue).toLocaleString()}) + 綜合麵線 <strong>{familyStats['綜合麵線'].qty} 碗</strong> + 單點加花枝羹 <strong>{addonSquidCnt} 次</strong> = 共 <strong>{squidBowlsUsed} 碗</strong>使用</div>
                          <div>💡 <strong>依進貨估算每碗花枝羹成本</strong>：約 <strong style={{ color: '#0ea5e9' }}>NT$ {squidBowlsUsed > 0 ? (squidStat.totalCost / squidBowlsUsed).toFixed(2) : '0'} / 碗</strong></div>
                        </div>
                      </div>

                      {/* Card 3: 蚵仔 (鮮蚵) */}
                      <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong style={{ fontSize: '0.95rem', color: '#e11d48' }}>③ 【蚵仔（鮮蚵）】</strong>
                          <span style={{ fontSize: '0.72rem', padding: '2px 8px', borderRadius: '10px', backgroundColor: 'rgba(225, 29, 72, 0.12)', color: '#e11d48', fontWeight: 'bold' }}>
                            佔總進貨 {totalPurchaseCost > 0 ? (oysterStat.totalCost / totalPurchaseCost * 100).toFixed(1) : 0}%
                          </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', backgroundColor: 'var(--bg-card)', padding: '10px', borderRadius: '8px', border: '1px solid var(--border)', fontSize: '0.78rem' }}>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>區間進貨總花費</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: 'var(--text-main)' }}>NT$ {oysterStat.totalCost.toLocaleString()}</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              共進貨 {oysterStat.count} 次 (累計 {oysterStat.totalQtyNum} 斤/包)
                            </div>
                          </div>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>折算平均每月進貨</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: '#e11d48' }}>NT$ {Math.round(oysterStat.totalCost / monthsInPeriod).toLocaleString()} / 月</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              月均進貨 {(oysterStat.totalQtyNum / monthsInPeriod).toFixed(1)} 斤/月 ($130/斤)
                            </div>
                          </div>
                        </div>
                        <div style={{ fontSize: '0.76rem', color: 'var(--text-main)', lineHeight: '1.5' }}>
                          <div>📦 <strong>區間進貨與產能估算</strong>：共進貨 <strong>{oysterStat.totalQtyNum} 斤/包</strong> {oysterStat.totalQtyNum > 0 ? `，平均每斤鮮蚵約供應 ${(oysterBowlsUsed / oysterStat.totalQtyNum).toFixed(1)} 碗蚵仔麵線` : ''}</div>
                          <div>🍜 <strong>銷售連動</strong>：蚵仔麵線 <strong>{familyStats['蚵仔麵線'].qty} 碗</strong> (營收 ${Math.round(familyStats['蚵仔麵線'].revenue).toLocaleString()}) + 單點加蚵仔 <strong>{addonOysterCnt} 次</strong> = 共 <strong>{oysterBowlsUsed} 份</strong>使用 (綜合麵線預設不含蚵仔)</div>
                          <div>⚠️ <strong>依進貨估算每碗鮮蚵成本</strong>：約 <strong style={{ color: '#e11d48' }}>NT$ {oysterBowlsUsed > 0 ? (oysterStat.totalCost / oysterBowlsUsed).toFixed(2) : '0'} / 碗</strong> (全店單碗成本最高配料，建議留意每勺出餐份量)</div>
                        </div>
                      </div>

                      {/* Card 4: 湯底與麵體 (調味粉 + 紅麵線) */}
                      <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong style={{ fontSize: '0.95rem', color: '#8b5cf6' }}>④ 【湯底與麵體（調味粉 + 紅麵線）】</strong>
                          <span style={{ fontSize: '0.72rem', padding: '2px 8px', borderRadius: '10px', backgroundColor: 'rgba(139, 92, 246, 0.12)', color: '#8b5cf6', fontWeight: 'bold' }}>
                            佔總進貨 {totalPurchaseCost > 0 ? (baseSoupNoodleCost / totalPurchaseCost * 100).toFixed(1) : 0}%
                          </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', backgroundColor: 'var(--bg-card)', padding: '10px', borderRadius: '8px', border: '1px solid var(--border)', fontSize: '0.78rem' }}>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>區間進貨總花費</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: 'var(--text-main)' }}>NT$ {baseSoupNoodleCost.toLocaleString()}</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              調味粉 ${powderStat.totalCost.toLocaleString()} ({powderPurchasedSets}套) + 紅麵線 ${redNoodleStat.totalCost.toLocaleString()} ({redNoodlePurchasedPacks}包)
                            </div>
                          </div>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>折算平均每月進貨</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: '#8b5cf6' }}>NT$ {Math.round(baseSoupNoodleCost / monthsInPeriod).toLocaleString()} / 月</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              月均調味粉 {(powderPurchasedSets / monthsInPeriod).toFixed(1)} 套 + 紅麵線 {(redNoodlePurchasedPacks / monthsInPeriod).toFixed(1)} 包
                            </div>
                          </div>
                        </div>
                        <div style={{ fontSize: '0.76rem', color: 'var(--text-main)', lineHeight: '1.5' }}>
                          <div>📦 <strong>依進貨數量估算產能</strong>：區間共售出 <strong>{totalNoodleBowls.toLocaleString()} 碗</strong>麵線 — 平均每套調味粉產出 <strong style={{ color: '#8b5cf6' }}>{bowlsPerPowderSet > 0 ? `${bowlsPerPowderSet.toFixed(1)} 碗/套` : '無進貨'}</strong>，平均每包紅麵線產出 <strong style={{ color: '#8b5cf6' }}>{bowlsPerRedNoodlePack > 0 ? `${bowlsPerRedNoodlePack.toFixed(1)} 碗/包` : '無進貨'}</strong></div>
                          <div>💡 <strong>依進貨估算每碗基礎湯麵成本</strong>：調味粉約 <strong>NT$ {powderCostPerBowl.toFixed(2)}</strong> + 紅麵線約 <strong>NT$ {redNoodleCostPerBowl.toFixed(2)}</strong> = <strong style={{ color: '#8b5cf6' }}>NT$ {baseSoupNoodleCostPerBowl.toFixed(2)} / 碗</strong></div>
                        </div>
                      </div>

                      {/* Card 5: 鮮肉包 */}
                      <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong style={{ fontSize: '0.95rem', color: '#10b981' }}>⑤ 【鮮肉包（單點 / 套餐升級 / 量販包）】</strong>
                          <span style={{ fontSize: '0.72rem', padding: '2px 8px', borderRadius: '10px', backgroundColor: 'rgba(16, 185, 129, 0.12)', color: '#10b981', fontWeight: 'bold' }}>
                            高毛利加購王牌
                          </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', backgroundColor: 'var(--bg-card)', padding: '10px', borderRadius: '8px', border: '1px solid var(--border)', fontSize: '0.78rem' }}>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>區間進貨總花費</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: 'var(--text-main)' }}>NT$ {bunPurchaseStat.totalCost.toLocaleString()}</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              進貨 {bunPurchaseStat.totalQtyNum} 包 ({bunPurchaseStat.totalQtyNum * 10} 顆，$15/顆)
                            </div>
                          </div>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>折算平均每月進貨</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: '#10b981' }}>NT$ {Math.round(bunPurchaseStat.totalCost / monthsInPeriod).toLocaleString()} / 月</div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              月均進貨 {(bunPurchaseStat.totalQtyNum / monthsInPeriod).toFixed(1)} 包 ({Math.round(bunPurchaseStat.totalQtyNum * 10 / monthsInPeriod)} 顆/月)
                            </div>
                          </div>
                        </div>
                        <div style={{ fontSize: '0.76rem', color: 'var(--text-main)', lineHeight: '1.5' }}>
                          <div>🥟 <strong>區間進貨 vs 實際總售出</strong>：進貨 <strong>{(bunPurchaseStat.totalQtyNum * 10).toLocaleString()} 顆</strong>，售出共 <strong style={{ color: '#10b981' }}>{totalBunsSold.toLocaleString()} 顆</strong> (單點 <strong>{bunSingleQty} 顆</strong> + B/C套餐升級 <strong>{bunUpgradeQty} 顆</strong> + 量販包 <strong>{bunBulkPacks * 10} 顆</strong> + 外送套餐 <strong>{bunDeliveryComboQty} 顆</strong>)</div>
                          <div>💰 <strong>創造總營收與毛利</strong>：約 <strong>NT$ {Math.round(totalBunsEstimatedRev).toLocaleString()}</strong> (以進貨單價 $15/顆核算毛利率高達 <strong style={{ color: '#10b981' }}>{totalBunsEstimatedRev > 0 ? ((1 - (totalBunsSold * 15) / totalBunsEstimatedRev) * 100).toFixed(1) : 0}%</strong>)</div>
                        </div>
                      </div>

                      {/* Card 6: 泡菜 & 辛香佐料 */}
                      <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '14px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong style={{ fontSize: '0.95rem', color: '#f59e0b' }}>⑥ 【泡菜 & 免費辛香佐料（香菜/蒜/醋）】</strong>
                          <span style={{ fontSize: '0.72rem', padding: '2px 8px', borderRadius: '10px', backgroundColor: 'rgba(245, 158, 11, 0.12)', color: '#f59e0b', fontWeight: 'bold' }}>
                            佔總進貨 {totalPurchaseCost > 0 ? ((kimchiStat.totalCost + condimentsCost) / totalPurchaseCost * 100).toFixed(1) : 0}%
                          </span>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', backgroundColor: 'var(--bg-card)', padding: '10px', borderRadius: '8px', border: '1px solid var(--border)', fontSize: '0.78rem' }}>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>泡菜區間進貨 (月均)</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: 'var(--text-main)' }}>
                              NT$ {kimchiStat.totalCost.toLocaleString()} <span style={{ fontSize: '0.78rem', color: '#f59e0b' }}>(${Math.round(kimchiStat.totalCost / monthsInPeriod).toLocaleString()}/月)</span>
                            </div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              進貨 {kimchiStat.totalQtyNum} 包 ($125/包，月均 {(kimchiStat.totalQtyNum / monthsInPeriod).toFixed(1)} 包/月)
                            </div>
                          </div>
                          <div>
                            <div style={{ color: 'var(--text-muted)' }}>香菜/蒜/醋合計 (月均)</div>
                            <div style={{ fontSize: '1.15rem', fontWeight: '900', color: 'var(--text-main)' }}>
                              NT$ {condimentsCost.toLocaleString()} <span style={{ fontSize: '0.78rem', color: '#f59e0b' }}>(${Math.round(condimentsCost / monthsInPeriod).toLocaleString()}/月)</span>
                            </div>
                            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                              香菜 ${getItemStat('香菜').totalCost} / 蒜 ${(getItemStat('大蒜').totalCost + getItemStat('蒜末').totalCost)} / 醋 ${getItemStat('醋').totalCost}
                            </div>
                          </div>
                        </div>
                        <div style={{ fontSize: '0.76rem', color: 'var(--text-main)', lineHeight: '1.5' }}>
                          <div>📦 <strong>泡菜進貨與單獨販售扣除</strong>：區間共進貨 <strong>{kimchiStat.totalQtyNum} 包</strong> (NT$ {kimchiStat.totalCost.toLocaleString()})，扣除單獨販售 <strong>{kimchiRetailPacks} 包</strong> (成本 <strong>NT$ {kimchiRetailCost.toLocaleString()}</strong>、創造營收 <strong>NT$ {Math.round(kimchiSoldRev).toLocaleString()}</strong>) 後，實際用於麵線免費佐料共 <strong style={{ color: '#f59e0b' }}>{kimchiForNoodlesPacks} 包 (NT$ {kimchiForNoodlesCost.toLocaleString()})</strong> {kimchiForNoodlesPacks > 0 ? `，平均每包搭配 ${(totalNoodleBowls / kimchiForNoodlesPacks).toFixed(1)} 碗麵線` : ''}</div>
                          <div>💡 <strong>依進貨估算每碗麵線分攤佐料成本 (已排除單獨販售泡菜)</strong>：麵線用泡菜約 <strong style={{ color: '#f59e0b' }}>NT$ {totalNoodleBowls > 0 ? (kimchiForNoodlesCost / totalNoodleBowls).toFixed(2) : '0'} / 碗</strong> ＋ 香菜蒜醋約 <strong>NT$ {totalNoodleBowls > 0 ? (condimentsCost / totalNoodleBowls).toFixed(2) : '0'} / 碗</strong></div>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* SECTION 3: MONTHLY BREAKDOWN TABLE IN SELECTED RANGE */}
                  {sortedMonths.length > 0 && (
                    <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '16px' }}>
                      <h5 style={{ fontSize: '0.92rem', fontWeight: '900', margin: '0 0 12px 0', color: 'var(--text-main)' }}>
                        📅 區間各月份營業額 vs 食材進貨支出對照表
                      </h5>
                      <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                          <thead>
                            <tr style={{ backgroundColor: 'var(--bg-card)', borderBottom: '2px solid var(--border)', color: 'var(--text-muted)' }}>
                              <th style={{ padding: '10px 12px' }}>月份</th>
                              <th style={{ padding: '10px 12px' }}>有效訂單</th>
                              <th style={{ padding: '10px 12px' }}>麵線總碗數 (大 / 小)</th>
                              <th style={{ padding: '10px 12px' }}>當月營業額 (A)</th>
                              <th style={{ padding: '10px 12px' }}>當月進貨支出 (B)</th>
                              <th style={{ padding: '10px 12px' }}>進貨佔營收比 (B/A)</th>
                              <th style={{ padding: '10px 12px' }}>當月食材毛利 (A-B)</th>
                              <th style={{ padding: '10px 12px' }}>通路營收拆解</th>
                            </tr>
                          </thead>
                          <tbody>
                            {sortedMonths.map(mRow => {
                              const ratio = mRow.revenue > 0 ? (mRow.purchases / mRow.revenue * 100) : 0;
                              const gross = mRow.revenue - mRow.purchases;
                              return (
                                <tr key={mRow.month} style={{ borderBottom: '1px solid var(--border)' }}>
                                  <td style={{ padding: '10px 12px', fontWeight: '900' }}>{mRow.month}</td>
                                  <td style={{ padding: '10px 12px' }}>{mRow.orders.toLocaleString()} 單</td>
                                  <td style={{ padding: '10px 12px' }}>
                                    <strong>{mRow.bowls.toLocaleString()} 碗</strong> <span style={{ color: 'var(--text-muted)', fontSize: '0.74rem' }}>({mRow.largeBowls}大 / {mRow.smallBowls}小)</span>
                                  </td>
                                  <td style={{ padding: '10px 12px', fontWeight: 'bold', color: 'var(--primary)' }}>NT$ {Math.round(mRow.revenue).toLocaleString()}</td>
                                  <td style={{ padding: '10px 12px', fontWeight: 'bold', color: '#ef4444' }}>NT$ {Math.round(mRow.purchases).toLocaleString()}</td>
                                  <td style={{ padding: '10px 12px', fontWeight: 'bold', color: ratio > 65 ? '#ef4444' : '#10b981' }}>
                                    {ratio.toFixed(1)}%
                                  </td>
                                  <td style={{ padding: '10px 12px', fontWeight: '900', color: gross >= 0 ? '#10b981' : '#ef4444' }}>
                                    {gross >= 0 ? '+' : ''}NT$ {Math.round(gross).toLocaleString()}
                                  </td>
                                  <td style={{ padding: '10px 12px', fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                                    現場/LINE: ${Math.round(mRow.chStore).toLocaleString()}
                                    {mRow.chUber > 0 ? ` ｜ Uber: $${Math.round(mRow.chUber).toLocaleString()}` : ''}
                                    {mRow.chPanda > 0 ? ` ｜ Panda: $${Math.round(mRow.chPanda).toLocaleString()}` : ''}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* SECTION 4: MAIN MENU PRODUCT SALES & GROSS MARGIN TABLE */}
                  <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '16px' }}>
                    <h5 style={{ fontSize: '0.92rem', fontWeight: '900', margin: '0 0 12px 0', color: 'var(--text-main)' }}>
                      🍜 各主餐品項區間銷量 vs 對應配料成本與預估毛利率排行
                    </h5>
                    <div style={{ overflowX: 'auto' }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                        <thead>
                          <tr style={{ backgroundColor: 'var(--bg-card)', borderBottom: '2px solid var(--border)', color: 'var(--text-muted)' }}>
                            <th style={{ padding: '10px 12px' }}>主餐品項系列</th>
                            <th style={{ padding: '10px 12px' }}>區間總銷量 (大碗 / 小碗)</th>
                            <th style={{ padding: '10px 12px' }}>佔麵線總銷量比</th>
                            <th style={{ padding: '10px 12px' }}>折算月均銷量</th>
                            <th style={{ padding: '10px 12px' }}>區間累計營收</th>
                            <th style={{ padding: '10px 12px' }}>平均每碗售價</th>
                            <th style={{ padding: '10px 12px' }}>每碗預估食材成本</th>
                            <th style={{ padding: '10px 12px' }}>預估毛利率</th>
                            <th style={{ padding: '10px 12px' }}>配料結構說明</th>
                          </tr>
                        </thead>
                        <tbody>
                          {Object.values(familyStats)
                            .sort((a, b) => b.qty - a.qty)
                            .map(fam => {
                              const share = totalNoodleBowls > 0 ? (fam.qty / totalNoodleBowls * 100) : 0;
                              const avgPrice = fam.qty > 0 ? (fam.revenue / fam.qty) : 0;
                              const estCost = fam.estUnitBaseCost + fam.estUnitToppingCost;
                              const margin = avgPrice > 0 ? ((avgPrice - estCost) / avgPrice * 100) : 0;
                              return (
                                <tr key={fam.name} style={{ borderBottom: '1px solid var(--border)' }}>
                                  <td style={{ padding: '10px 12px', fontWeight: '900' }}>{fam.name}</td>
                                  <td style={{ padding: '10px 12px' }}>
                                    <strong>{fam.qty.toLocaleString()} 碗</strong>{' '}
                                    <span style={{ fontSize: '0.73rem', color: 'var(--text-muted)' }}>({fam.large}大 / {fam.small}小)</span>
                                  </td>
                                  <td style={{ padding: '10px 12px', fontWeight: 'bold' }}>{share.toFixed(1)}%</td>
                                  <td style={{ padding: '10px 12px' }}>{Math.round(fam.qty / monthsInPeriod).toLocaleString()} 碗/月</td>
                                  <td style={{ padding: '10px 12px', fontWeight: 'bold', color: 'var(--primary)' }}>NT$ {Math.round(fam.revenue).toLocaleString()}</td>
                                  <td style={{ padding: '10px 12px' }}>NT$ {avgPrice.toFixed(1)}</td>
                                  <td style={{ padding: '10px 12px', color: '#ef4444', fontWeight: 'bold' }}>
                                    ~NT$ {estCost.toFixed(1)} <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: 'normal' }}>(湯麵${fam.estUnitBaseCost}+料${fam.estUnitToppingCost})</span>
                                  </td>
                                  <td style={{ padding: '10px 12px', fontWeight: '900', color: margin >= 68 ? '#10b981' : '#f59e0b' }}>
                                    {fam.qty > 0 ? `~${margin.toFixed(1)}%` : '-'}
                                  </td>
                                  <td style={{ padding: '10px 12px', fontSize: '0.74rem', color: 'var(--text-muted)' }}>{fam.note}</td>
                                </tr>
                              );
                            })}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* SECTION 5: COMPLETE INGREDIENT PURCHASE RANKING TABLE (CLICK TO EXPAND RECORDS) */}
                  <div style={{ backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', borderRadius: '10px', padding: '16px' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', flexWrap: 'wrap', gap: '10px' }}>
                      <div>
                        <h5 style={{ fontSize: '0.92rem', fontWeight: '900', margin: '0 0 2px 0', color: 'var(--text-main)' }}>
                          📋 區間全店進貨食材排行榜 ({sortedItemsList.length} 項食材・點擊任一列可展開進貨明細)
                        </h5>
                        <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                          自動列出區間內每一項進貨食材的累計花費、佔總成本比例、進貨數量、折算月均進貨量與月均花費。
                        </span>
                      </div>
                      <input
                        type="text"
                        placeholder="🔍 搜尋食材名稱 (例: 腸、花枝、蚵仔、要你命)..."
                        value={costItemSearch}
                        onChange={(e) => setCostItemSearch(e.target.value)}
                        style={{
                          padding: '6px 12px',
                          fontSize: '0.8rem',
                          borderRadius: '6px',
                          border: '1px solid var(--border)',
                          backgroundColor: 'var(--bg-card)',
                          color: 'var(--text-main)',
                          minWidth: '240px'
                        }}
                      />
                    </div>

                    <div style={{ overflowX: 'auto' }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                        <thead>
                          <tr style={{ backgroundColor: 'var(--bg-card)', borderBottom: '2px solid var(--border)', color: 'var(--text-muted)' }}>
                            <th style={{ padding: '10px 12px' }}>排名</th>
                            <th style={{ padding: '10px 12px' }}>食材 / 品項名稱</th>
                            <th style={{ padding: '10px 12px' }}>區間進貨總額</th>
                            <th style={{ padding: '10px 12px' }}>佔總進貨比</th>
                            <th style={{ padding: '10px 12px' }}>進貨次數 (累計數量)</th>
                            <th style={{ padding: '10px 12px' }}>折算月均進貨量</th>
                            <th style={{ padding: '10px 12px' }}>折算月均花費</th>
                            <th style={{ padding: '10px 12px' }}>各月份進貨分佈</th>
                          </tr>
                        </thead>
                        <tbody>
                          {sortedItemsList.map((item, idx) => {
                            const share = totalPurchaseCost > 0 ? (item.totalCost / totalPurchaseCost * 100) : 0;
                            const monthlyAvg = item.totalCost / monthsInPeriod;
                            const monthlyAvgQty = item.totalQtyNum / monthsInPeriod;
                            const isExpanded = expandedCostItem === item.name;
                            const monthTags = Object.entries(item.months).sort((a, b) => a[0].localeCompare(b[0]));

                            return (
                              <React.Fragment key={item.name}>
                                <tr
                                  onClick={() => setExpandedCostItem(isExpanded ? null : item.name)}
                                  style={{
                                    borderBottom: '1px solid var(--border)',
                                    cursor: 'pointer',
                                    backgroundColor: isExpanded ? 'rgba(16, 185, 129, 0.06)' : 'transparent'
                                  }}
                                  title="點擊展開/收起此食材的進貨明細"
                                >
                                  <td style={{ padding: '10px 12px', fontWeight: 'bold', color: 'var(--text-muted)' }}>#{idx + 1}</td>
                                  <td style={{ padding: '10px 12px', fontWeight: '900', color: 'var(--text-main)' }}>
                                    {item.name} <span style={{ fontSize: '0.7rem', color: '#10b981' }}>{isExpanded ? '▴' : '▾'}</span>
                                  </td>
                                  <td style={{ padding: '10px 12px', fontWeight: '900', color: '#ef4444' }}>
                                    NT$ {Math.round(item.totalCost).toLocaleString()}
                                  </td>
                                  <td style={{ padding: '10px 12px', fontWeight: 'bold' }}>{share.toFixed(1)}%</td>
                                  <td style={{ padding: '10px 12px' }}>
                                    {item.count} 次 <span style={{ color: 'var(--text-muted)', fontSize: '0.74rem' }}>(累計 {item.totalQtyNum})</span>
                                  </td>
                                  <td style={{ padding: '10px 12px', fontWeight: 'bold', color: '#10b981' }}>
                                    {monthlyAvgQty >= 0.1 ? `${monthlyAvgQty.toFixed(1)} / 月` : '-'}
                                  </td>
                                  <td style={{ padding: '10px 12px', fontWeight: '900', color: 'var(--primary)' }}>
                                    NT$ {Math.round(monthlyAvg).toLocaleString()} / 月
                                  </td>
                                  <td style={{ padding: '10px 12px' }}>
                                    <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                                      {monthTags.map(([mKey, mVal]) => (
                                        <span key={mKey} style={{ fontSize: '0.7rem', padding: '1px 6px', borderRadius: '4px', backgroundColor: 'var(--bg-card)', border: '1px solid var(--border)', color: 'var(--text-muted)' }}>
                                          {mKey}: ${Math.round(mVal).toLocaleString()}
                                        </span>
                                      ))}
                                    </div>
                                  </td>
                                </tr>
                                {isExpanded && (
                                  <tr style={{ backgroundColor: 'var(--bg-card)', borderBottom: '2px solid var(--border)' }}>
                                    <td colSpan="8" style={{ padding: '12px 20px' }}>
                                      <div style={{ fontSize: '0.76rem', fontWeight: 'bold', marginBottom: '6px', color: '#10b981' }}>
                                        📄 【{item.name}】於 {startStr} ～ {endStr} 區間內之進貨明細 ({item.records.length} 筆)：
                                      </div>
                                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: '6px' }}>
                                        {item.records.map((rec, rIdx) => (
                                          <div key={rIdx} style={{ padding: '6px 10px', borderRadius: '6px', backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', fontSize: '0.75rem', display: 'flex', justifyContent: 'space-between' }}>
                                            <span>📅 {rec.date} ｜ {rec.vendor}</span>
                                            <strong>{rec.quantity} — <span style={{ color: '#ef4444' }}>${Math.round(rec.cost).toLocaleString()}</span></strong>
                                          </div>
                                        ))}
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </React.Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>
        </main>

      {/* VENDOR MANAGEMENT MODAL (V3: multi-items support + editable vendors) */}
      {showVendorModal && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0,0,0,0.5)',
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          zIndex: 1000,
          padding: '20px'
        }}>
          <div style={{
            backgroundColor: 'var(--bg-card)',
            border: '1px solid var(--border)',
            borderRadius: '8px',
            width: '100%',
            maxWidth: '560px',
            padding: '24px',
            boxShadow: 'var(--shadow-lg)',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border)', paddingBottom: '12px' }}>
              <h4 style={{ fontSize: '1rem', fontWeight: 'bold', margin: 0 }}>⚙️ 進貨廠商與預設品項資料管理</h4>
              <button 
                onClick={() => {
                  setShowVendorModal(false);
                  setEditingVendorIndex(null);
                  setNewVendorName('');
                  setNewVendorItems([{ name: '紅麵線', qty: '10斤', cost: '600' }]);
                }}
                style={{ background: 'none', border: 'none', fontSize: '1.2rem', cursor: 'pointer', color: 'var(--text-muted)' }}
              >
                ×
              </button>
            </div>

            {/* List of existing vendors */}
            <div style={{ maxHeight: '180px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <span style={{ fontSize: '0.75rem', fontWeight: 'bold', color: 'var(--text-muted)' }}>現有廠商清單 (點選編輯可修改廠商名稱與所有品項)</span>
              {vendors.map((v, vIdx) => (
                <div key={v.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', backgroundColor: 'var(--bg-body)', padding: '8px 12px', borderRadius: '6px', border: '1px solid var(--border)' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', fontSize: '0.75rem', flex: 1, marginRight: '8px' }}>
                    <strong>🏢 {v.name}</strong>
                    <div style={{ color: 'var(--text-muted)', fontSize: '0.7rem', display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '2px' }}>
                      {v.items.map((item, idx) => (
                        <span key={idx} style={{ backgroundColor: 'var(--bg-card)', padding: '2px 6px', borderRadius: '4px', border: '1px solid var(--border)' }}>
                          {item.name}: {item.qty} / {item.cost}元
                        </span>
                      ))}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button 
                      onClick={() => {
                        setEditingVendorIndex(vIdx);
                        setNewVendorName(v.name);
                        setNewVendorItems(v.items.map(item => ({ name: item.name, qty: item.qty, cost: String(item.cost) })));
                      }}
                      style={{ padding: '4px 8px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', cursor: 'pointer' }}
                    >
                      ✏️ 編輯
                    </button>
                    <button 
                      onClick={() => handleDeleteVendor(v.id, v.name)}
                      style={{ padding: '4px 8px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid #ef4444', backgroundColor: 'transparent', color: '#ef4444', cursor: 'pointer' }}
                    >
                      🗑️ 刪除
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {/* Add/Edit Vendor Form */}
            <form onSubmit={(e) => {
              e.preventDefault();
              if (!newVendorName) return;
              const filteredItems = newVendorItems
                .filter(item => item.name.trim() !== '')
                .map(item => ({
                  name: item.name,
                  qty: item.qty || '10斤',
                  cost: Number(item.cost) || 0
                }));

              if (filteredItems.length === 0) {
                alert("請至少新增一個進貨品項！");
                return;
              }

              let updated;
              if (editingVendorIndex !== null) {
                // EDIT MODE
                updated = vendors.map((v, idx) => {
                  if (idx === editingVendorIndex) {
                    return { ...v, name: newVendorName, items: filteredItems };
                  }
                  return v;
                });
                setEditingVendorIndex(null);
                alert("廠商資訊修改成功！");
              } else {
                // ADD MODE
                const newV = {
                  id: 'v_' + Date.now(),
                  name: newVendorName,
                  items: filteredItems
                };
                updated = [...vendors, newV];
                setSelectedVendorId(newV.id);
                setSelectedVendorItemIndex('0');
                alert("廠商新增成功！");
              }
              setVendors(updated);
              localStorage.setItem('restaurant_vendors_v2', JSON.stringify(updated));
              saveVendorsToCloud(updated);
              setNewVendorName('');
              setNewVendorItems([{ name: '紅麵線', qty: '10斤', cost: '600' }]);
            }} style={{
              backgroundColor: 'var(--bg-body)',
              border: '1px solid var(--border)',
              borderRadius: '6px',
              padding: '14px',
              display: 'flex',
              flexDirection: 'column',
              gap: '10px'
            }}>
              <span style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>
                {editingVendorIndex !== null ? '✏️ 編輯廠商與預設進貨資訊' : '➕ 新增廠商與預設進貨資訊'}
              </span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>廠商名稱 *</label>
                <input 
                  type="text" 
                  placeholder="例: 大明麵粉廠"
                  required
                  value={newVendorName}
                  onChange={(e) => setNewVendorName(e.target.value)}
                  style={{ padding: '6px 10px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                />
              </div>

              <div style={{ borderTop: '1px dashed var(--border)', paddingTop: '8px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '0.7rem', fontWeight: 'bold' }}>📋 預設進貨品項列表</span>
                  <button 
                    type="button" 
                    onClick={() => setNewVendorItems([...newVendorItems, { name: '', qty: '10斤', cost: '600' }])}
                    style={{ padding: '2px 8px', fontSize: '0.65rem', borderRadius: '4px', border: '1px solid var(--primary)', color: 'var(--primary)', backgroundColor: 'transparent', cursor: 'pointer', fontWeight: 'bold' }}
                  >
                    ＋ 新增品項
                  </button>
                </div>

                {newVendorItems.map((item, idx) => (
                  <div key={idx} style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                    <input 
                      type="text" 
                      placeholder="品項 (例: 紅麵線)" 
                      required
                      value={item.name}
                      onChange={(e) => {
                        const updated = [...newVendorItems];
                        updated[idx].name = e.target.value;
                        setNewVendorItems(updated);
                      }}
                      style={{ flex: 2, padding: '4px 6px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                    />
                    <input 
                      type="text" 
                      placeholder="數量 (例: 10斤)" 
                      value={item.qty}
                      onChange={(e) => {
                        const updated = [...newVendorItems];
                        updated[idx].qty = e.target.value;
                        setNewVendorItems(updated);
                      }}
                      style={{ flex: 1.5, padding: '4px 6px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                    />
                    <input 
                      type="number" 
                      placeholder="金額" 
                      value={item.cost}
                      onChange={(e) => {
                        const updated = [...newVendorItems];
                        updated[idx].cost = e.target.value;
                        setNewVendorItems(updated);
                      }}
                      style={{ flex: 1.5, padding: '4px 6px', fontSize: '0.7rem', borderRadius: '4px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                    />
                    {newVendorItems.length > 1 && (
                      <button 
                        type="button" 
                        onClick={() => setNewVendorItems(newVendorItems.filter((_, i) => i !== idx))}
                        style={{ padding: '4px 8px', fontSize: '0.7rem', border: 'none', background: 'none', color: '#ef4444', cursor: 'pointer' }}
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))}
              </div>

              <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end', marginTop: '6px' }}>
                {editingVendorIndex !== null && (
                  <button 
                    type="button" 
                    onClick={() => {
                      setEditingVendorIndex(null);
                      setNewVendorName('');
                      setNewVendorItems([{ name: '紅麵線', qty: '10斤', cost: '600' }]);
                    }}
                    style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-main)', cursor: 'pointer' }}
                  >
                    ❌ 取消編輯
                  </button>
                )}
                <button 
                  type="submit" 
                  style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '4px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', cursor: 'pointer' }}
                >
                  {editingVendorIndex !== null ? '💾 儲存修改' : '➕ 儲存並新增廠商'}
                </button>
              </div>
            </form>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', borderTop: '1px solid var(--border)', paddingTop: '12px' }}>
              <button 
                onClick={() => {
                  setShowVendorModal(false);
                  setEditingVendorIndex(null);
                  setNewVendorName('');
                  setNewVendorItems([{ name: '紅麵線', qty: '10斤', cost: '600' }]);
                }}
                style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)', cursor: 'pointer', fontWeight: 'bold' }}
              >
                關閉視窗
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ✍️ 登錄大單位製作量彈窗 (Batch Log Modal - 每日登記與月度統計) */}
      {showBatchLogModal && (
        <div className="modal-backdrop" style={{ zIndex: 1100 }}>
          <div className="modal-content" style={{ maxWidth: '680px', width: '95%', maxHeight: '90vh', overflowY: 'auto', borderRadius: '16px', padding: '24px', textAlign: 'left' }}>
            {/* Header */}
            <div className="modal-header" style={{ padding: 0, borderBottom: 'none', marginBottom: '16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '1.25rem' }}>🍲</span>
                <h3 style={{ margin: 0, fontSize: '1.15rem', color: 'var(--primary)', fontWeight: 'bold' }}>
                  大單位物料製作量登記 (每日登記與月度統計)
                </h3>
              </div>
              <button className="close-btn" onClick={() => setShowBatchLogModal(false)}>&times;</button>
            </div>

            {/* Selectors: Month & Template */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px', marginBottom: '14px' }}>
              <div>
                <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                  📅 目標對帳月份
                </label>
                <input
                  type="month"
                  value={batchLogMonth}
                  onChange={(e) => {
                    const ym = e.target.value;
                    setBatchLogMonth(ym);
                    // Update entry date to match selected month if not in same month
                    if (!batchLogEntryDate.startsWith(ym)) {
                      setBatchLogEntryDate(`${ym}-01`);
                    }
                    const existingMonthCount = monthlyBatchLogs[ym]?.[batchLogTemplateId] || '';
                    setBatchLogCount(existingMonthCount ? String(existingMonthCount) : '');
                  }}
                  required
                  style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.9rem' }}
                />
              </div>

              <div>
                <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                  🍲 製作物料項目
                </label>
                <select
                  value={batchLogTemplateId}
                  onChange={(e) => {
                    const tid = e.target.value;
                    setBatchLogTemplateId(tid);
                    const matched = (batchYieldTemplates || []).find(t => t.id === tid);
                    if (matched) {
                      setBatchLogCost(String(matched.batchCost || 350));
                      setBatchLogEntryCost(String(matched.batchCost || 350));
                    }
                    const existingMonthCount = monthlyBatchLogs[batchLogMonth]?.[tid] || '';
                    setBatchLogCount(existingMonthCount ? String(existingMonthCount) : '');
                    // Load entry date count
                    const dayCount = monthlyBatchLogs[batchLogMonth]?.daily?.[batchLogEntryDate]?.[tid];
                    setBatchLogEntryCount(dayCount !== undefined ? String(dayCount) : '');
                    setBatchLogEntryNotes(monthlyBatchLogs[batchLogMonth]?.daily?.[batchLogEntryDate]?.[`${tid}_notes`] || '');
                  }}
                  style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.9rem' }}
                >
                  {(batchYieldTemplates || []).map(t => (
                    <option key={t.id} value={t.id}>{t.name} (單位: {t.batchUnit})</option>
                  ))}
                </select>
              </div>
            </div>

            {/* Month Summary Stats Box */}
            {(() => {
              const matchedTmpl = (batchYieldTemplates || []).find(t => t.id === batchLogTemplateId);
              const monthOrders = orders.filter(o => {
                if (o.status !== 'completed' && o.status !== 'received') return false;
                let dStr = '';
                if (o.timestamp) dStr = new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
                else if (o.time) dStr = o.time.slice(0, 10);
                else if (o.created_at) dStr = new Date(o.created_at).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
                return dStr.startsWith(batchLogMonth);
              });

              let mBig = 0, mSmall = 0;
              monthOrders.forEach(o => {
                const itArr = Array.isArray(o.items) ? o.items : (o.items?.cart || []);
                itArr.forEach(it => {
                  const isMatch = (it.category === matchedTmpl?.category) ||
                                  (matchedTmpl?.category === 'mee-sua' && (it.name?.includes('麵線') || it.name?.includes('清麵線') || it.name?.includes('綜合')));
                  if (isMatch) {
                    const qty = Number(it.quantity) || 1;
                    const specStr = String(it.specs || it.spec || '');
                    if (specStr.includes(matchedTmpl?.portionSpecs[1]?.label || '大碗') || specStr.includes('大')) {
                      mBig += qty;
                    } else {
                      mSmall += qty;
                    }
                  }
                });
              });

              const totalPotsMonth = getBatchPotsForMonth(batchLogMonth, batchLogTemplateId);
              const totalCostMonth = getBatchCostForMonth(batchLogMonth, batchLogTemplateId, matchedTmpl?.batchCost || 350);
              const loggedDaysMonth = getBatchDailyDaysCount(batchLogMonth, batchLogTemplateId);

              return (
                <div style={{
                  backgroundColor: 'rgba(139, 92, 246, 0.08)',
                  border: '1px solid rgba(139, 92, 246, 0.25)',
                  borderRadius: '10px',
                  padding: '12px 16px',
                  marginBottom: '16px',
                  fontSize: '0.85rem'
                }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' }}>
                    <div style={{ color: '#7c3aed', fontWeight: 'bold' }}>
                      📊 {batchLogMonth} 月份統計概況：
                    </div>
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                      💡 POS 實售：大碗 <strong>{mBig}</strong> 碗 ＋ 小碗 <strong>{mSmall}</strong> 碗（共 <strong>{mBig + mSmall}</strong> 碗）
                    </div>
                  </div>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '10px' }}>
                    <div style={{ backgroundColor: 'var(--bg-card)', padding: '8px 12px', borderRadius: '6px', border: '1px solid var(--border)' }}>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>🍲 本月累計製作</div>
                      <div style={{ fontSize: '1.15rem', fontWeight: 'bold', color: '#8b5cf6' }}>
                        {totalPotsMonth} <span style={{ fontSize: '0.75rem' }}>{matchedTmpl?.batchUnit || '大鍋'}</span>
                      </div>
                    </div>

                    <div style={{ backgroundColor: 'var(--bg-card)', padding: '8px 12px', borderRadius: '6px', border: '1px solid var(--border)' }}>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>💰 本月物料總成本</div>
                      <div style={{ fontSize: '1.15rem', fontWeight: 'bold', color: '#ef4444' }}>
                        NT$ {totalCostMonth.toLocaleString()}
                      </div>
                    </div>

                    <div style={{ backgroundColor: 'var(--bg-card)', padding: '8px 12px', borderRadius: '6px', border: '1px solid var(--border)' }}>
                      <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>📅 逐日登記天數</div>
                      <div style={{ fontSize: '1.15rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                        {loggedDaysMonth} <span style={{ fontSize: '0.75rem' }}>天</span>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* Tab Navigation: Daily Logging vs Monthly Lump Sum */}
            <div style={{ display: 'flex', borderBottom: '1px solid var(--border)', marginBottom: '16px', gap: '8px' }}>
              <button
                type="button"
                onClick={() => setBatchLogTab('daily')}
                style={{
                  padding: '8px 16px',
                  fontSize: '0.85rem',
                  fontWeight: 'bold',
                  border: 'none',
                  borderBottom: batchLogTab === 'daily' ? '3px solid #8b5cf6' : '3px solid transparent',
                  backgroundColor: 'transparent',
                  color: batchLogTab === 'daily' ? '#8b5cf6' : 'var(--text-muted)',
                  cursor: 'pointer'
                }}
              >
                📅 依每日逐日登記 (推薦)
              </button>
              <button
                type="button"
                onClick={() => setBatchLogTab('monthly')}
                style={{
                  padding: '8px 16px',
                  fontSize: '0.85rem',
                  fontWeight: 'bold',
                  border: 'none',
                  borderBottom: batchLogTab === 'monthly' ? '3px solid #8b5cf6' : '3px solid transparent',
                  backgroundColor: 'transparent',
                  color: batchLogTab === 'monthly' ? '#8b5cf6' : 'var(--text-muted)',
                  cursor: 'pointer'
                }}
              >
                🗓️ 整月快速設定 (歷史月份)
              </button>
            </div>

            {/* TAB 1: DAILY LOGGING */}
            {batchLogTab === 'daily' && (() => {
              const matchedTmpl = (batchYieldTemplates || []).find(t => t.id === batchLogTemplateId);
              const mData = monthlyBatchLogs[batchLogMonth] || {};
              const dailyLogs = mData.daily || {};
              const recordedDates = Object.keys(dailyLogs).filter(d => Number(dailyLogs[d]?.[batchLogTemplateId]) > 0).sort();

              const handleQuickSaveEntry = (e) => {
                if (e && e.preventDefault) e.preventDefault();
                const cnt = Number(batchLogEntryCount) || 0;
                if (cnt <= 0) {
                  alert("請輸入大於 0 的鍋數！如需清除該日紀錄請點擊「清除此日紀錄」按鈕。");
                  return;
                }
                handleSaveDailyBatchLog(batchLogEntryDate, batchLogTemplateId, cnt, batchLogEntryCost, batchLogEntryNotes);
                alert(`✓ 已儲存 ${batchLogEntryDate} 製作量：${cnt} ${matchedTmpl?.batchUnit || '大鍋'}`);
              };

              const existingForSelectedDate = dailyLogs[batchLogEntryDate]?.[batchLogTemplateId];

              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                  {/* Single Day Edit Box */}
                  <div style={{
                    backgroundColor: 'var(--bg-card)',
                    border: '1px solid var(--border)',
                    borderRadius: '10px',
                    padding: '14px 16px'
                  }}>
                    <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '10px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <span>✍️ 單日快速登記 / 修改：</span>
                      {existingForSelectedDate !== undefined && Number(existingForSelectedDate) > 0 && (
                        <span style={{ fontSize: '0.75rem', color: '#8b5cf6', fontWeight: 'bold' }}>
                          (目前該日已記錄: {existingForSelectedDate} {matchedTmpl?.batchUnit})
                        </span>
                      )}
                    </div>

                    <form onSubmit={handleQuickSaveEntry} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '10px', alignItems: 'flex-end' }}>
                      <div>
                        <label style={{ fontSize: '0.75rem', color: 'var(--text-muted)', display: 'block', marginBottom: '3px' }}>
                          登記日期
                        </label>
                        <input
                          type="date"
                          value={batchLogEntryDate}
                          onChange={(e) => {
                            const newD = e.target.value;
                            setBatchLogEntryDate(newD);
                            const dayYm = newD.slice(0, 7);
                            const dayLog = monthlyBatchLogs[dayYm]?.daily?.[newD];
                            const dayCnt = dayLog?.[batchLogTemplateId];
                            setBatchLogEntryCount(dayCnt !== undefined ? String(dayCnt) : '');
                            setBatchLogEntryCost(String(dayLog?.[`${batchLogTemplateId}_cost`] || matchedTmpl?.batchCost || '350'));
                            setBatchLogEntryNotes(dayLog?.[`${batchLogTemplateId}_notes`] || '');
                          }}
                          required
                          style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                        />
                      </div>

                      <div>
                        <label style={{ fontSize: '0.75rem', color: 'var(--text-muted)', display: 'block', marginBottom: '3px' }}>
                          當日製作量 ({matchedTmpl?.batchUnit || '大鍋'}) *
                        </label>
                        <div style={{ display: 'inline-flex', width: '100%', border: '1px solid var(--border)', borderRadius: '6px', overflow: 'hidden' }}>
                          <button
                            type="button"
                            onClick={() => {
                              const curr = parseFloat(batchLogEntryCount) || 0;
                              setBatchLogEntryCount(String(Math.max(0, Math.round((curr - 0.5) * 10) / 10)));
                            }}
                            style={{ padding: '6px 8px', border: 'none', backgroundColor: 'var(--bg-body)', cursor: 'pointer', fontWeight: 'bold' }}
                            title="減少半鍋 (-0.5)"
                          >
                            -
                          </button>
                          <input
                            type="number"
                            min="0.5"
                            step="0.5"
                            value={batchLogEntryCount}
                            onChange={(e) => setBatchLogEntryCount(e.target.value)}
                            placeholder="鍋數 (如: 0.5 或 1)"
                            required
                            style={{ flex: 1, textAlign: 'center', border: 'none', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontWeight: 'bold', fontSize: '0.95rem' }}
                          />
                          <button
                            type="button"
                            onClick={() => {
                              const curr = parseFloat(batchLogEntryCount) || 0;
                              setBatchLogEntryCount(String(Math.round((curr + 0.5) * 10) / 10));
                            }}
                            style={{ padding: '6px 8px', border: 'none', backgroundColor: '#8b5cf6', color: 'white', cursor: 'pointer', fontWeight: 'bold' }}
                            title="增加半鍋 (+0.5)"
                          >
                            +
                          </button>
                        </div>
                      </div>

                      <div>
                        <label style={{ fontSize: '0.75rem', color: 'var(--text-muted)', display: 'block', marginBottom: '3px' }}>
                          單鍋成本 (元)
                        </label>
                        <input
                          type="number"
                          value={batchLogEntryCost}
                          onChange={(e) => setBatchLogEntryCost(e.target.value)}
                          placeholder="350"
                          style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                        />
                      </div>

                      <div>
                        <label style={{ fontSize: '0.75rem', color: 'var(--text-muted)', display: 'block', marginBottom: '3px' }}>
                          當日備註 (選填)
                        </label>
                        <input
                          type="text"
                          value={batchLogEntryNotes}
                          onChange={(e) => setBatchLogEntryNotes(e.target.value)}
                          placeholder="例: 加煮/連假"
                          style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                        />
                      </div>

                      <div style={{ display: 'flex', gap: '6px' }}>
                        <button
                          type="submit"
                          style={{
                            flex: 1,
                            padding: '7px 12px',
                            borderRadius: '6px',
                            border: 'none',
                            backgroundColor: '#8b5cf6',
                            color: 'white',
                            fontWeight: 'bold',
                            fontSize: '0.82rem',
                            cursor: 'pointer',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          💾 儲存該日
                        </button>
                        {existingForSelectedDate !== undefined && Number(existingForSelectedDate) > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              if (window.confirm(`確定要清除 ${batchLogEntryDate} 的製作紀錄嗎？`)) {
                                handleDeleteDailyBatchLog(batchLogEntryDate, batchLogTemplateId);
                                setBatchLogEntryCount('');
                                setBatchLogEntryNotes('');
                              }
                            }}
                            style={{
                              padding: '7px 10px',
                              borderRadius: '6px',
                              border: '1px solid #ef4444',
                              backgroundColor: 'transparent',
                              color: '#ef4444',
                              fontWeight: 'bold',
                              fontSize: '0.82rem',
                              cursor: 'pointer'
                            }}
                            title="清除此日紀錄"
                          >
                            🗑️
                          </button>
                        )}
                      </div>
                    </form>
                  </div>

                  {/* Daily Records Table for this Month */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                      <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                        📋 {batchLogMonth} 月份每日登記明細 ({recordedDates.length} 天已登記)
                      </span>
                    </div>

                    {recordedDates.length === 0 ? (
                      <div style={{
                        padding: '24px',
                        textAlign: 'center',
                        backgroundColor: 'var(--bg-body)',
                        borderRadius: '8px',
                        border: '1px dashed var(--border)',
                        color: 'var(--text-muted)',
                        fontSize: '0.85rem'
                      }}>
                        💡 {batchLogMonth} 月份尚無逐日登記紀錄。<br />
                        請在上方選擇日期並輸入製作鍋數儲存，系統將會自動即時累計！
                      </div>
                    ) : (
                      <div style={{ maxHeight: '240px', overflowY: 'auto', border: '1px solid var(--border)', borderRadius: '8px' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', textAlign: 'left' }}>
                          <thead>
                            <tr style={{ backgroundColor: 'var(--bg-body)', borderBottom: '1px solid var(--border)' }}>
                              <th style={{ padding: '8px 10px' }}>日期</th>
                              <th style={{ padding: '8px 10px' }}>星期</th>
                              <th style={{ padding: '8px 10px' }}>製作量</th>
                              <th style={{ padding: '8px 10px' }}>單鍋成本</th>
                              <th style={{ padding: '8px 10px' }}>物料金額</th>
                              <th style={{ padding: '8px 10px' }}>備註</th>
                              <th style={{ padding: '8px 10px', textAlign: 'center' }}>操作</th>
                            </tr>
                          </thead>
                          <tbody>
                            {recordedDates.map(dateStr => {
                              const dLog = dailyLogs[dateStr] || {};
                              const cnt = Number(dLog[batchLogTemplateId]) || 0;
                              const cost = Number(dLog[`${batchLogTemplateId}_cost`]) || matchedTmpl?.batchCost || 350;
                              const notes = dLog[`${batchLogTemplateId}_notes`] || '';
                              const subtotal = cnt * cost;
                              
                              const d = new Date(dateStr + 'T00:00:00');
                              const dayNames = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
                              const dayName = dayNames[d.getDay()] || '';
                              const isWeekend = d.getDay() === 0 || d.getDay() === 6;

                              return (
                                <tr key={dateStr} style={{ borderBottom: '1px solid var(--border)' }}>
                                  <td style={{ padding: '8px 10px', fontWeight: 'bold' }}>{dateStr}</td>
                                  <td style={{ padding: '8px 10px', color: isWeekend ? '#ef4444' : 'var(--text-muted)', fontWeight: isWeekend ? 'bold' : 'normal' }}>
                                    {dayName}
                                  </td>
                                  <td style={{ padding: '8px 10px', fontWeight: 'bold', color: '#8b5cf6' }}>
                                    {cnt} {matchedTmpl?.batchUnit}
                                  </td>
                                  <td style={{ padding: '8px 10px' }}>NT$ {cost}</td>
                                  <td style={{ padding: '8px 10px', fontWeight: 'bold' }}>NT$ {subtotal.toLocaleString()}</td>
                                  <td style={{ padding: '8px 10px', color: 'var(--text-muted)' }}>{notes || '-'}</td>
                                  <td style={{ padding: '8px 10px', textAlign: 'center' }}>
                                    <div style={{ display: 'inline-flex', gap: '4px' }}>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setBatchLogEntryDate(dateStr);
                                          setBatchLogEntryCount(String(cnt));
                                          setBatchLogEntryCost(String(cost));
                                          setBatchLogEntryNotes(notes);
                                        }}
                                        style={{ padding: '2px 6px', fontSize: '0.72rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'transparent', cursor: 'pointer' }}
                                        title="載入上方修改"
                                      >
                                        ✏️ 修改
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          if (window.confirm(`確定要清除 ${dateStr} 的製作紀錄嗎？`)) {
                                            handleDeleteDailyBatchLog(dateStr, batchLogTemplateId);
                                          }
                                        }}
                                        style={{ padding: '2px 6px', fontSize: '0.72rem', borderRadius: '4px', border: '1px solid #ef4444', backgroundColor: 'transparent', color: '#ef4444', cursor: 'pointer' }}
                                        title="刪除"
                                      >
                                        🗑️
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* TAB 2: MONTHLY LUMP SUM */}
            {batchLogTab === 'monthly' && (
              <form onSubmit={handleSaveBatchLog} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <div style={{ backgroundColor: 'rgba(234, 88, 12, 0.08)', border: '1px solid rgba(234, 88, 12, 0.3)', borderRadius: '8px', padding: '10px 14px', fontSize: '0.8rem', color: '#c2410c' }}>
                  ⚠️ 提示：若該月份已有上方「逐日登記」明細，系統會優先自動累計每日數據。此處供過去歷史月份一次輸入整月總鍋數使用。
                </div>

                <div>
                  <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--primary)', display: 'block', marginBottom: '4px' }}>
                    🔢 該月份指定總製作量 (鍋數/桶數) <span style={{ color: '#ef4444' }}>*</span>
                  </label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <input
                      type="number"
                      step="0.5"
                      min="0.5"
                      placeholder="例如: 50 或 50.5"
                      value={batchLogCount}
                      onChange={(e) => setBatchLogCount(e.target.value)}
                      required
                      style={{ flex: 1, padding: '10px 12px', borderRadius: '8px', border: '2px solid var(--primary)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '1.1rem', fontWeight: 'bold' }}
                    />
                    <span style={{ fontSize: '1rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                      {(batchYieldTemplates || []).find(t => t.id === batchLogTemplateId)?.batchUnit || '大鍋'}
                    </span>
                  </div>
                </div>

                <div>
                  <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                    💰 單一單位物料成本 (元 / 鍋)
                  </label>
                  <input
                    type="number"
                    placeholder="例如: 350"
                    value={batchLogCost}
                    onChange={(e) => setBatchLogCost(e.target.value)}
                    style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.9rem' }}
                  />
                </div>

                <div>
                  <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                    📝 備註說明 (選填)
                  </label>
                  <input
                    type="text"
                    placeholder="例: 歷史月份整月設定"
                    value={batchLogNotes}
                    onChange={(e) => setBatchLogNotes(e.target.value)}
                    style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                  />
                </div>

                <div style={{ display: 'flex', gap: '10px', marginTop: '6px' }}>
                  <button
                    type="submit"
                    style={{ flex: 1, padding: '10px', borderRadius: '8px', border: 'none', backgroundColor: '#8b5cf6', color: 'white', fontWeight: 'bold', cursor: 'pointer' }}
                  >
                    確認儲存整月總量
                  </button>
                </div>
              </form>
            )}

            {/* Bottom Close Bar */}
            <div style={{ marginTop: '16px', paddingTop: '12px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                onClick={() => setShowBatchLogModal(false)}
                style={{ padding: '8px 18px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-main)', cursor: 'pointer', fontWeight: 'bold', fontSize: '0.85rem' }}
              >
                關閉視窗
              </button>
            </div>
          </div>
        </div>
      )}


      {/* ⚙️ 按月報表統計模組開關設定彈窗 (Monthly Report Modules Config Modal) */}
      {showReportConfigModal && (
        <div className="modal-backdrop" style={{ zIndex: 1150 }}>
          <div className="modal-content" style={{ maxWidth: '520px', borderRadius: '16px', padding: '24px', textAlign: 'left' }}>
            <div className="modal-header" style={{ padding: 0, borderBottom: 'none', marginBottom: '16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '1.25rem' }}>⚙️</span>
                <h3 style={{ margin: 0, fontSize: '1.15rem', color: 'var(--primary)', fontWeight: 'bold' }}>
                  按月報表統計模組顯示設定
                </h3>
              </div>
              <button className="close-btn" onClick={() => setShowReportConfigModal(false)}>&times;</button>
            </div>

            <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', margin: '0 0 16px 0', lineHeight: '1.5' }}>
              💡 <strong>所有勾選變更皆為「即時自動儲存」</strong>。不需按儲存按鈕，下次或在其他裝置進入時會自動保持您設定的模組狀態。
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '20px' }}>
              {[
                {
                  key: 'kpiSummary',
                  icon: '📊',
                  title: '核心財務損益總覽卡片',
                  desc: '營業總額、固定成本、變動採購成本、預估淨利、淨利率與成本佔比。'
                },
                {
                  key: 'deliveryPlatforms',
                  icon: '🛵',
                  title: '門市現場 vs 外送雙平台 (Uber Eats & foodpanda) 效益與抽成分析',
                  desc: '門市與各外送平台之營業額(原價)、平台扣趴抽成佣金、實際進帳、平均客單價與麵線大小碗分佈。'
                },
                {
                  key: 'batchYield',
                  icon: '🍲',
                  title: '大單位物料換算與產能效益分析 (大小碗分析)',
                  desc: '一鍋/桶能賣幾碗？每鍋產出率、大小碗平均比例、每鍋營收與毛利換算。'
                },
                {
                  key: 'specsBreakdown',
                  icon: '🏷️',
                  title: '後台商品規格銷售分佈月統計',
                  desc: '自動連動後台商品設定之多規格，統計各商品大小碗、口味、規格銷售碗數與比例。'
                },
                {
                  key: 'ingredientUsage',
                  icon: '🥬',
                  title: '各食材區間用量與採購統計',
                  desc: '自動彙整所選區間內各項食材與耗材的總用量、日均消耗、進貨次數、平均單價與成本佔比。'
                },
                {
                  key: 'weekdayWeekend',
                  icon: '⚖️',
                  title: '平日 vs 假日 營收與客單價對比',
                  desc: '平日與假日營業額佔比、營業天數、日均營收與平均每單消費均消。'
                },
                {
                  key: 'dayOfWeek',
                  icon: '📅',
                  title: '週一至週日 營業熱度長條分佈圖',
                  desc: '星期一到星期日各天平均日營業額與客單表現。'
                },
                {
                  key: 'monthlyLedger',
                  icon: '📝',
                  title: '各月損益結算歷程對帳明細表',
                  desc: '月份財務對帳清單、系統 vs 人工營業額補登歷程與財務健康狀態。'
                }
              ].map(item => {
                const isChecked = monthlyReportVisibility[item.key] !== false;
                return (
                  <div
                    key={item.key}
                    onClick={() => handleToggleMonthlyModule(item.key)}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '12px',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      border: isChecked ? '1.5px solid var(--primary)' : '1px solid var(--border)',
                      backgroundColor: isChecked ? 'rgba(234, 88, 12, 0.04)' : 'var(--bg-body)',
                      cursor: 'pointer',
                      transition: 'all 0.15s'
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={() => {}} // Handled by parent div
                      style={{ marginTop: '3px', cursor: 'pointer' }}
                    />
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: '0.85rem', fontWeight: 'bold', color: isChecked ? 'var(--primary)' : 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '4px' }}>
                        <span>{item.icon}</span> {item.title}
                      </div>
                      <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '2px', lineHeight: '1.4' }}>
                        {item.desc}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Quick Action Presets */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--border)', paddingTop: '14px', flexWrap: 'wrap', gap: '8px' }}>
              <div style={{ display: 'flex', gap: '6px' }}>
                <button
                  type="button"
                  onClick={() => {
                    applyAndSaveMonthlyVisibility({ kpiSummary: true, batchYield: true, specsBreakdown: true, weekdayWeekend: true, dayOfWeek: true, monthlyLedger: true });
                  }}
                  style={{ padding: '5px 10px', fontSize: '0.75rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-main)', cursor: 'pointer', fontWeight: 'bold' }}
                >
                  ✨ 全選開啟
                </button>
                <button
                  type="button"
                  onClick={() => {
                    applyAndSaveMonthlyVisibility({ kpiSummary: true, batchYield: false, specsBreakdown: false, weekdayWeekend: false, dayOfWeek: false, monthlyLedger: true });
                  }}
                  style={{ padding: '5px 10px', fontSize: '0.75rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-muted)', cursor: 'pointer' }}
                  title="僅保留核心營收與明細表，隱藏大小碗與週間圖表"
                >
                  📉 極簡財務模式
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <span style={{ fontSize: '0.75rem', color: '#16a34a', fontWeight: 'bold', display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <span>✓</span> 即時自動儲存中
                </span>
                <button
                  type="button"
                  onClick={() => setShowReportConfigModal(false)}
                  style={{ padding: '6px 18px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)', fontWeight: 'bold', fontSize: '0.82rem', cursor: 'pointer' }}
                >
                  關閉
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ⚙️ 大單位換算模板設定彈窗 (Batch Template Modal) */}
      {showBatchTemplateModal && (
        <div className="modal-backdrop" style={{ zIndex: 1100 }}>
          <div className="modal-content" style={{ maxWidth: '480px', borderRadius: '16px', padding: '24px', textAlign: 'left' }}>
            <div className="modal-header" style={{ padding: 0, borderBottom: 'none', marginBottom: '16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0, fontSize: '1.15rem', color: 'var(--primary)', fontWeight: 'bold' }}>
                {editingBatchTemplate ? '✏️ 編輯大單位物料模板' : '➕ 新增大單位物料模板'}
              </h3>
              <button className="close-btn" onClick={() => setShowBatchTemplateModal(false)}>&times;</button>
            </div>

            <form onSubmit={handleSaveBatchTemplate} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {/* 🔗 Import from Backend Menu Items */}
              <div style={{ backgroundColor: 'rgba(234, 88, 12, 0.06)', padding: '10px', borderRadius: '8px', border: '1px dashed var(--primary)' }}>
                <label style={{ fontSize: '0.78rem', fontWeight: 'bold', color: 'var(--primary)', display: 'block', marginBottom: '4px' }}>
                  🔗 從後台商品規格快速匯入 (自動帶入小碗/大碗規格與成本)
                </label>
                <select
                  value={selectedImportItemId}
                  onChange={(e) => {
                    const itemId = e.target.value;
                    setSelectedImportItemId(itemId);
                    if (!itemId) return;
                    const matched = (menuItems || []).find(m => String(m.id) === String(itemId));
                    if (!matched) return;

                    setTmplName(matched.name);
                    setTmplCat(matched.category || 'mee-sua');
                    if (matched.customizations?.cost_price) {
                      setTmplCost(String(matched.customizations.cost_price));
                    }

                    // Auto-parse radio options (e.g. size)
                    let foundRadio = null;
                    if (matched.customizations && typeof matched.customizations === 'object') {
                      Object.values(matched.customizations).forEach(val => {
                        if (val && val.type === 'radio' && Array.isArray(val.options) && val.options.length >= 2) {
                          foundRadio = val;
                        }
                      });
                    }

                    if (foundRadio && foundRadio.options.length >= 2) {
                      setTmplSmallLabel(foundRadio.options[0].label || '小碗');
                      setTmplBigLabel(foundRadio.options[1].label || '大碗');
                      const p1 = Number(foundRadio.options[0].priceChange) || 0;
                      const p2 = Number(foundRadio.options[1].priceChange) || 0;
                      const baseP = Number(matched.price) || 60;
                      const ratio = baseP > 0 ? ((baseP + p2) / (baseP + p1)).toFixed(2) : '1.35';
                      setTmplBigWeight(ratio);
                    }
                  }}
                  style={{ width: '100%', padding: '6px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', fontSize: '0.8rem' }}
                >
                  <option value="">-- 點此挑選後台商品自動帶入規格 --</option>
                  {(menuItems || []).filter(m => m.category !== 'settings' && m.price > 0).map(m => (
                    <option key={m.id} value={m.id}>
                      {m.name} ({m.category}) - NT$ {m.price}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                  物料名稱
                </label>
                <input
                  type="text"
                  placeholder="例如: 🍜 招牌柴魚手工麵線"
                  value={tmplName}
                  onChange={(e) => setTmplName(e.target.value)}
                  required
                  style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.9rem' }}
                />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                <div>
                  <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                    大單位名稱
                  </label>
                  <input
                    type="text"
                    placeholder="例如: 大鍋 / 桶 / 箱"
                    value={tmplUnit}
                    onChange={(e) => setTmplUnit(e.target.value)}
                    required
                    style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.9rem' }}
                  />
                </div>

                <div>
                  <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                    單一單位預估成本 (NT$)
                  </label>
                  <input
                    type="number"
                    placeholder="例如: 350"
                    value={tmplCost}
                    onChange={(e) => setTmplCost(e.target.value)}
                    style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.9rem' }}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                <div>
                  <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                    小單位 (基準) 名稱
                  </label>
                  <input
                    type="text"
                    placeholder="小碗 / 中杯"
                    value={tmplSmallLabel}
                    onChange={(e) => setTmplSmallLabel(e.target.value)}
                    required
                    style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.9rem' }}
                  />
                </div>

                <div>
                  <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                    大單位規格名稱
                  </label>
                  <input
                    type="text"
                    placeholder="大碗 / 大杯"
                    value={tmplBigLabel}
                    onChange={(e) => setTmplBigLabel(e.target.value)}
                    required
                    style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.9rem' }}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                <div>
                  <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                    大碗份量比重 (倍數)
                  </label>
                  <input
                    type="number"
                    step="0.05"
                    placeholder="例如: 1.35 或 1.5"
                    value={tmplBigWeight}
                    onChange={(e) => setTmplBigWeight(e.target.value)}
                    required
                    style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.9rem' }}
                  />
                </div>

                <div>
                  <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                    標準預期產出份數
                  </label>
                  <input
                    type="number"
                    placeholder="例如: 40"
                    value={tmplExpectedPortions}
                    onChange={(e) => setTmplExpectedPortions(e.target.value)}
                    required
                    style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.9rem' }}
                  />
                </div>
              </div>

              <div>
                <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', display: 'block', marginBottom: '4px' }}>
                  備註說明 (選填)
                </label>
                <input
                  type="text"
                  placeholder="配方或物料備註"
                  value={tmplNote}
                  onChange={(e) => setTmplNote(e.target.value)}
                  style={{ width: '100%', padding: '8px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                />
              </div>

              <div style={{ display: 'flex', gap: '10px', marginTop: '10px' }}>
                <button
                  type="button"
                  onClick={() => setShowBatchTemplateModal(false)}
                  style={{ flex: 1, padding: '10px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-main)', cursor: 'pointer' }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  style={{ flex: 1.5, padding: '10px', borderRadius: '8px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', cursor: 'pointer' }}
                >
                  儲存模板
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MANUAL REVENUE MODAL */}
      {showManualRevModal && (
        <div className="modal-backdrop" style={{ zIndex: 1100 }}>
          <div className="modal-content" style={{ maxWidth: '400px', padding: '24px', borderRadius: '16px', boxSizing: 'border-box', textAlign: 'left' }}>
            <div className="modal-header" style={{ padding: 0, borderBottom: 'none', marginBottom: '16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ fontSize: '1.1rem', fontWeight: 'bold', margin: 0 }}>
                ✍️ 登錄人工接單/未登錄營業收入
              </h3>
              <button className="close-btn" style={{ background: 'none', border: 'none', fontSize: '1.5rem', cursor: 'pointer', color: 'var(--text-muted)' }} onClick={() => setShowManualRevModal(false)}>&times;</button>
            </div>
            
            <form onSubmit={(e) => {
              e.preventDefault();
              handleSaveManualRevenue(manualRevDate, manualRevAmount);
            }} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>進貨/營業日期</label>
                <input 
                  type="date"
                  required
                  value={manualRevDate}
                  onChange={(e) => setManualRevDate(e.target.value)}
                  style={{ padding: '8px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>手動補登營業額 (NT$)</label>
                <input 
                  type="number"
                  placeholder="例如: 1500"
                  required
                  min="0"
                  value={manualRevAmount}
                  onChange={(e) => setManualRevAmount(e.target.value)}
                  style={{ padding: '8px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                />
              </div>

              <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end', marginTop: '12px' }}>
                <button 
                  type="button"
                  onClick={() => setShowManualRevModal(false)}
                  style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-main)', cursor: 'pointer' }}
                >
                  取消
                </button>
                <button 
                  type="submit"
                  style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '6px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', cursor: 'pointer' }}
                >
                  💾 儲存並同步雲端
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      

      {/* 🧩 Module Center Modal */}
      <ModuleCenterModal
        isOpen={showModuleCenterModal}
        onClose={() => setShowModuleCenterModal(false)}
        onModulesUpdated={(newMods) => setActiveModules(newMods)}
      />

      {/* 🏷️ Tag Manager Modal (自訂評鑑標籤管理 - 支援編輯、刪除、載入行業範本) */}
      {showTagManagerModal && (() => {
        const defaultTemplates = {
          fruit: [
            { id: 'f1', name: '🍏 品質極佳', isGood: true },
            { id: 'f2', name: '🌟 甜度高/口感極佳', isGood: true },
            { id: 'f3', name: '⚖️ 足秤無損', isGood: true },
            { id: 'f4', name: '🌿 當天現採新鮮', isGood: true },
            { id: 'f5', name: '📦 包裝保護完整', isGood: true },
            { id: 'f6', name: '🚚 送貨準時', isGood: true },
            { id: 'f7', name: '⚠️ 輕微壓傷/瑕疵', isGood: false },
            { id: 'f8', name: '🚨 損耗偏高', isGood: false },
            { id: 'f9', name: '⏰ 延遲送達', isGood: false },
            { id: 'f10', name: '📉 甜度/熟度不均', isGood: false }
          ],
          restaurant: [
            { id: 'r1', name: '🥩 新鮮無異味', isGood: true },
            { id: 'r2', name: '❄️ 冷鏈溫控良好', isGood: true },
            { id: 'r3', name: '⏱️ 效期新鮮', isGood: true },
            { id: 'r4', name: '💰 批發價格優惠', isGood: true },
            { id: 'r5', name: '🤝 配合度高', isGood: true },
            { id: 'r6', name: '⚠️ 效期偏短', isGood: false },
            { id: 'r7', name: '❌ 少送/缺件', isGood: false },
            { id: 'r8', name: '⏰ 延遲送達', isGood: false },
            { id: 'r9', name: '💸 漲價通知', isGood: false }
          ],
          retail: [
            { id: 'g1', name: '📦 耐摔耐重', isGood: true },
            { id: 'g2', name: '📐 尺寸規格精準', isGood: true },
            { id: 'g3', name: '💰 批發底價', isGood: true },
            { id: 'g4', name: '🚚 快速出貨', isGood: true },
            { id: 'g5', name: '⚠️ 外箱破損', isGood: false },
            { id: 'g6', name: '❌ 規格錯誤', isGood: false }
          ]
        };

        const handleLoadTemplate = async (type) => {
          if (!confirm(`確定要載入【${type === 'fruit' ? '水果生鮮' : (type === 'restaurant' ? '餐飲食材' : '通用包材')}】評鑑標籤範本嗎？`)) return;
          const tplTags = defaultTemplates[type] || defaultTemplates.fruit;
          setVendorEvalTags(tplTags);
          localStorage.setItem('restaurant_vendor_eval_tags', JSON.stringify(tplTags));
          try {
            const tagKey = 'SYSTEM_SETTING_VENDOR_EVAL_TAGS';
            await supabase.from('menu_items').upsert([{ id: 9992, name: tagKey, price: 0, category: 'settings', description: JSON.stringify(tplTags) }]);
          } catch (err) {}
          alert("✅ 標籤範本載入成功！");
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
              maxWidth: '560px',
              width: '100%',
              maxHeight: '90vh',
              overflowY: 'auto',
              boxShadow: 'var(--shadow-xl)',
              border: '2px solid var(--primary)',
              animation: 'fadeIn 0.2s ease'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', borderBottom: '1px solid var(--border)', paddingBottom: '10px' }}>
                <h3 style={{ margin: 0, fontSize: '1.15rem', fontWeight: '900', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '8px' }}>
                  🏷️ 自訂供應商評鑑標籤庫
                </h3>
                <button
                  type="button"
                  onClick={() => setShowTagManagerModal(false)}
                  style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: '1.4rem', cursor: 'pointer' }}
                >
                  ✕
                </button>
              </div>

              {/* Template Quick Loader */}
              <div style={{ padding: '10px 14px', borderRadius: '8px', backgroundColor: 'rgba(255, 107, 53, 0.08)', border: '1px solid rgba(255, 107, 53, 0.2)', marginBottom: '14px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                <span style={{ fontSize: '0.78rem', fontWeight: 'bold', color: 'var(--primary)' }}>
                  📂 一鍵載入行業專屬標籤庫:
                </span>
                <div style={{ display: 'flex', gap: '6px' }}>
                  <button
                    type="button"
                    onClick={() => handleLoadTemplate('fruit')}
                    style={{ padding: '4px 8px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', cursor: 'pointer', fontWeight: 'bold' }}
                  >
                    🍎 水果生鮮
                  </button>
                  <button
                    type="button"
                    onClick={() => handleLoadTemplate('restaurant')}
                    style={{ padding: '4px 8px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', cursor: 'pointer', fontWeight: 'bold' }}
                  >
                    🍜 餐飲食材
                  </button>
                  <button
                    type="button"
                    onClick={() => handleLoadTemplate('retail')}
                    style={{ padding: '4px 8px', fontSize: '0.75rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', cursor: 'pointer', fontWeight: 'bold' }}
                  >
                    📦 通用包材
                  </button>
                </div>
              </div>

              {/* Add New Tag Section */}
              <div style={{ padding: '14px', borderRadius: '10px', backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)', marginBottom: '18px' }}>
                <div style={{ fontSize: '0.82rem', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '8px' }}>
                  ➕ 新增自訂標籤
                </div>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '8px' }}>
                  <input
                    type="text"
                    value={newCustomTagName}
                    onChange={(e) => setNewCustomTagName(e.target.value)}
                    placeholder="例: 🍉 甜度爆表 或 🥩 油花均勻"
                    style={{ flex: 1, padding: '8px 10px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)' }}
                  />
                  <select
                    value={newCustomTagIsGood ? 'good' : 'bad'}
                    onChange={(e) => setNewCustomTagIsGood(e.target.value === 'good')}
                    style={{ padding: '8px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)' }}
                  >
                    <option value="good">🟢 正向好評</option>
                    <option value="bad">🔴 警示/需注意</option>
                  </select>
                  <button
                    type="button"
                    onClick={async () => {
                      if (!newCustomTagName.trim()) {
                        alert("請輸入標籤名稱！");
                        return;
                      }
                      const newTag = {
                        id: `tag_${Date.now()}`,
                        name: newCustomTagName.trim(),
                        isGood: newCustomTagIsGood
                      };
                      const updated = [...vendorEvalTags, newTag];
                      setVendorEvalTags(updated);
                      localStorage.setItem('restaurant_vendor_eval_tags', JSON.stringify(updated));
                      try {
                        const tagKey = 'SYSTEM_SETTING_VENDOR_EVAL_TAGS';
                        await supabase.from('menu_items').upsert([{ id: 9992, name: tagKey, price: 0, category: 'settings', description: JSON.stringify(updated) }]);
                      } catch (err) {}
                      setNewCustomTagName('');
                    }}
                    style={{ padding: '8px 16px', fontSize: '0.85rem', fontWeight: 'bold', backgroundColor: '#10b981', color: 'white', border: 'none', borderRadius: '6px', cursor: 'pointer', whiteSpace: 'nowrap' }}
                  >
                    新增
                  </button>
                </div>
              </div>

              {/* Tag List & Live Editable Badges */}
              <div style={{ marginBottom: '20px' }}>
                <div style={{ fontSize: '0.82rem', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '8px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span>現有標籤庫清單 ({vendorEvalTags.length} 個標籤):</span>
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>點擊文字即可直接編輯改名</span>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', maxHeight: '260px', overflowY: 'auto' }}>
                  {vendorEvalTags.map(tag => (
                    <div
                      key={tag.id || tag.name}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '8px 12px',
                        borderRadius: '8px',
                        backgroundColor: tag.isGood ? 'rgba(34, 197, 94, 0.08)' : 'rgba(239, 68, 68, 0.08)',
                        border: tag.isGood ? '1px solid rgba(34, 197, 94, 0.3)' : '1px solid rgba(239, 68, 68, 0.3)'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: 1 }}>
                        <span style={{
                          padding: '2px 6px',
                          borderRadius: '4px',
                          fontSize: '0.7rem',
                          fontWeight: 'bold',
                          backgroundColor: tag.isGood ? '#16a34a' : '#ef4444',
                          color: 'white'
                        }}>
                          {tag.isGood ? '好評' : '警示'}
                        </span>
                        <input
                          type="text"
                          value={tag.name}
                          onChange={async (e) => {
                            const newName = e.target.value;
                            const updated = vendorEvalTags.map(t => (t.id ? t.id === tag.id : t.name === tag.name) ? { ...t, name: newName } : t);
                            setVendorEvalTags(updated);
                            localStorage.setItem('restaurant_vendor_eval_tags', JSON.stringify(updated));
                            try {
                              const tagKey = 'SYSTEM_SETTING_VENDOR_EVAL_TAGS';
                              await supabase.from('menu_items').upsert([{ id: 9992, name: tagKey, price: 0, category: 'settings', description: JSON.stringify(updated) }]);
                            } catch (err) {}
                          }}
                          style={{
                            flex: 1,
                            padding: '4px 8px',
                            fontSize: '0.85rem',
                            fontWeight: 'bold',
                            border: '1px solid var(--border)',
                            backgroundColor: 'var(--bg-card)',
                            color: 'var(--text-main)',
                            borderRadius: '4px'
                          }}
                        />
                      </div>

                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        <button
                          type="button"
                          onClick={async () => {
                            const updated = vendorEvalTags.map(t => (t.id ? t.id === tag.id : t.name === tag.name) ? { ...t, isGood: !t.isGood } : t);
                            setVendorEvalTags(updated);
                            localStorage.setItem('restaurant_vendor_eval_tags', JSON.stringify(updated));
                            try {
                              const tagKey = 'SYSTEM_SETTING_VENDOR_EVAL_TAGS';
                              await supabase.from('menu_items').upsert([{ id: 9992, name: tagKey, price: 0, category: 'settings', description: JSON.stringify(updated) }]);
                            } catch (err) {}
                          }}
                          style={{ padding: '4px 8px', fontSize: '0.72rem', backgroundColor: 'transparent', border: '1px solid var(--border)', borderRadius: '4px', cursor: 'pointer', color: 'var(--text-muted)' }}
                          title="切換好評/警示屬性"
                        >
                          切換性質
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            const updated = vendorEvalTags.filter(t => (t.id ? t.id !== tag.id : t.name !== tag.name));
                            setVendorEvalTags(updated);
                            localStorage.setItem('restaurant_vendor_eval_tags', JSON.stringify(updated));
                            try {
                              const tagKey = 'SYSTEM_SETTING_VENDOR_EVAL_TAGS';
                              await supabase.from('menu_items').upsert([{ id: 9992, name: tagKey, price: 0, category: 'settings', description: JSON.stringify(updated) }]);
                            } catch (err) {}
                          }}
                          style={{ padding: '4px 8px', fontSize: '0.72rem', backgroundColor: 'transparent', border: '1px solid #ef4444', color: '#ef4444', borderRadius: '4px', cursor: 'pointer' }}
                          title="刪除標籤"
                        >
                          🗑️ 刪除
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div style={{ marginTop: '20px', display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  onClick={() => setShowTagManagerModal(false)}
                  style={{ padding: '8px 20px', fontSize: '0.85rem', fontWeight: 'bold', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)', border: '1px solid var(--border)', borderRadius: '8px', cursor: 'pointer' }}
                >
                  完成
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 💰 Cash Audit Prompt Modal (Daily Login Reminder) */}
      {showCashAuditPromptModal && (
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
            maxWidth: '460px',
            width: '100%',
            boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.5), 0 0 30px rgba(16, 185, 129, 0.3)',
            border: '2px solid #10b981',
            textAlign: 'center',
            animation: 'fadeIn 0.2s ease'
          }}>
            <div style={{ fontSize: '3.5rem', marginBottom: '12px' }}>💰</div>
            <h2 style={{ fontSize: '1.4rem', fontWeight: '900', color: 'var(--text-main)', margin: '0 0 10px 0' }}>
              今日尚未進行現金盤點
            </h2>
            <p style={{ fontSize: '0.9rem', color: 'var(--text-muted)', lineHeight: '1.6', marginBottom: '24px' }}>
              本日日期：<strong style={{ color: 'var(--primary)' }}>{getTodayLocalDate()}</strong><br />
              及時盤點抽屜實收現金並與系統營業額比對，能確保帳目精準並及早發現溢收或短少！
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <button
                type="button"
                onClick={() => {
                  setShowCashAuditPromptModal(false);
                  handleOpenCashAuditModal(getTodayLocalDate());
                }}
                style={{
                  width: '100%',
                  padding: '14px',
                  fontSize: '1.05rem',
                  fontWeight: '900',
                  backgroundColor: '#10b981',
                  color: 'white',
                  border: 'none',
                  borderRadius: '10px',
                  cursor: 'pointer',
                  boxShadow: '0 4px 12px rgba(16, 185, 129, 0.4)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px'
                }}
              >
                💵 立即進行現金盤點
              </button>

              <div style={{ display: 'flex', gap: '10px' }}>
                <button
                  type="button"
                  onClick={() => {
                    const todayStr = getTodayLocalDate();
                    localStorage.setItem('cash_audit_skip_' + todayStr, 'true');
                    setShowCashAuditPromptModal(false);
                  }}
                  style={{
                    flex: 1,
                    padding: '10px',
                    fontSize: '0.85rem',
                    fontWeight: 'bold',
                    backgroundColor: 'var(--bg-body)',
                    color: 'var(--text-muted)',
                    border: '1px solid var(--border)',
                    borderRadius: '8px',
                    cursor: 'pointer'
                  }}
                >
                  今日不再提示
                </button>

                <button
                  type="button"
                  onClick={() => setShowCashAuditPromptModal(false)}
                  style={{
                    flex: 1,
                    padding: '10px',
                    fontSize: '0.85rem',
                    fontWeight: 'bold',
                    backgroundColor: 'var(--bg-body)',
                    color: 'var(--text-muted)',
                    border: '1px solid var(--border)',
                    borderRadius: '8px',
                    cursor: 'pointer'
                  }}
                >
                  稍後提醒
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 💵 Cash Audit Entry & Calculation Modal */}
      {showCashAuditModal && (() => {
        const targetOrders = orders.filter(o => {
          const orderDate = new Date(o.timestamp).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
          return (o.status === 'completed' || o.status === 'received') && orderDate === auditDate;
        });
        const isUberOrder = (o) => (
          o.type === 'uber' || o.type === 'ubereats' || o.paymentMethod === 'ubereats' || String(o.serialNum || o.order_number || '').startsWith('U-')
        );
        const isPandaOrder = (o) => (
          o.type === 'foodpanda' || o.type === 'panda' || o.paymentMethod === 'foodpanda' || String(o.serialNum || o.order_number || '').startsWith('P-')
        );
        const manualForTarget = Number(manualRevenues[auditDate] || 0);
        const sysTotalRev = targetOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0) + manualForTarget;
        
        let sysLinePayRev = 0;
        let sysTwqrRev = 0;
        let sysOtherElectronicRev = 0;
        let sysDeliveryRev = 0;
        let sysCashOrdersRev = 0;

        targetOrders.forEach(o => {
          const amt = Number(o.total) || 0;
          if (isUberOrder(o) || isPandaOrder(o) || o.type === 'delivery') {
            sysDeliveryRev += amt;
            return;
          }
          const pm = String(o.paymentMethod || '').toLowerCase().trim();
          if (pm === 'linepay' || pm === 'line pay' || pm === 'line_pay') {
            sysLinePayRev += amt;
          } else if (pm === 'twqr' || pm === 'twqr_transfer' || pm.includes('twqr') || pm.includes('台灣 pay') || pm.includes('taiwan pay') || pm === '轉帳') {
            sysTwqrRev += amt;
          } else if (pm === 'card' || pm === 'credit' || pm === '信用卡' || pm === 'online' || pm === '線上付' || pm === '線上點餐' || pm === 'jkopay' || pm === '街口支付' || pm === '悠遊卡') {
            sysOtherElectronicRev += amt;
          } else {
            sysCashOrdersRev += amt;
          }
        });

        const sysNonCashRev = sysLinePayRev + sysTwqrRev + sysOtherElectronicRev + sysDeliveryRev;
        const sysCashRev = sysCashOrdersRev + manualForTarget;

        const counted = Number(auditCountedCash || 0);
        const floatVal = Number(auditDrawerFloat || 0);
        const netActual = counted - floatVal;
        const diff = netActual - sysCashRev;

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
              padding: '28px',
              maxWidth: '560px',
              width: '100%',
              maxHeight: '90vh',
              overflowY: 'auto',
              boxShadow: 'var(--shadow-xl)',
              border: '2px solid var(--primary)',
              animation: 'fadeIn 0.2s ease'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px', borderBottom: '1px solid var(--border)', paddingBottom: '12px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '1.6rem' }}>💵</span>
                  <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: '900', color: 'var(--text-main)' }}>
                    {editingAuditId ? '✏️ 編輯現金盤點紀錄' : '💰 每日實收現金盤點與對帳'}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setShowCashAuditModal(false)}
                  style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: '1.3rem', cursor: 'pointer' }}
                >
                  ✕
                </button>
              </div>

              {/* Date Selector */}
              <div style={{ marginBottom: '16px' }}>
                <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '6px' }}>
                  📅 盤點日期
                </label>
                <input
                  type="date"
                  value={auditDate}
                  onChange={(e) => setAuditDate(e.target.value)}
                  style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.95rem' }}
                />
              </div>

              {/* System Revenue Reference Card */}
              <div style={{
                backgroundColor: 'rgba(234, 88, 12, 0.08)',
                border: '1px solid rgba(234, 88, 12, 0.3)',
                borderRadius: '10px',
                padding: '14px 16px',
                marginBottom: '18px'
              }}>
                <div style={{ fontSize: '0.8rem', color: 'var(--primary)', fontWeight: 'bold', marginBottom: '6px' }}>
                  📊 系統當日帳目記錄 (自動核算)
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.9rem' }}>
                  <span>系統總營業額：<strong>NT$ {sysTotalRev.toLocaleString()}</strong> ({targetOrders.length} 筆)</span>
                  <span>錢箱應有現金：<strong style={{ color: '#16a34a', fontSize: '1.05rem' }}>NT$ {sysCashRev.toLocaleString()}</strong></span>
                </div>
                {sysNonCashRev > 0 && (
                  <div style={{ fontSize: '0.78rem', color: '#2563eb', marginTop: '6px', lineHeight: '1.4' }}>
                    <div>⚡ <strong>取代現金缺口合計：NT$ {sysNonCashRev.toLocaleString()}</strong></div>
                    <div style={{ color: 'var(--text-muted)', fontSize: '0.72rem', marginTop: '2px' }}>
                      {sysLinePayRev > 0 ? `🟢 LINE Pay: NT$ ${sysLinePayRev.toLocaleString()}   ` : ''}
                      {sysTwqrRev > 0 ? `🏦 TWQR: NT$ ${sysTwqrRev.toLocaleString()}   ` : ''}
                      {sysOtherElectronicRev > 0 ? `💳 電支刷卡: NT$ ${sysOtherElectronicRev.toLocaleString()}   ` : ''}
                      {sysDeliveryRev > 0 ? `🛵 外送平台: NT$ ${sysDeliveryRev.toLocaleString()}` : ''}
                    </div>
                  </div>
                )}
              </div>

              {/* Float & Counted Cash Inputs */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', marginBottom: '16px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '6px' }}>
                    🪙 抽屜零錢備用金 (NT$)
                  </label>
                  <input
                    type="number"
                    value={auditDrawerFloat}
                    onChange={(e) => setAuditDrawerFloat(e.target.value)}
                    placeholder="例: 3000"
                    style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.95rem' }}
                  />
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>開班時抽屜內的固定底層零錢</span>
                </div>

                <div>
                  <label style={{ display: 'block', fontSize: '0.85rem', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '6px' }}>
                    💵 抽屜盤點總現金 (NT$) *
                  </label>
                  <input
                    type="number"
                    value={auditCountedCash}
                    onChange={(e) => setAuditCountedCash(e.target.value)}
                    placeholder="例: 17200"
                    style={{ width: '100%', padding: '10px 12px', borderRadius: '8px', border: '2px solid #10b981', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '1.1rem', fontWeight: 'bold' }}
                  />
                  <span style={{ fontSize: '0.72rem', color: '#10b981' }}>抽屜內所有鈔票與硬幣加總</span>
                </div>
              </div>

              {/* Denominations Counter Toggle */}
              <div style={{ marginBottom: '18px' }}>
                <button
                  type="button"
                  onClick={() => setShowDenomCalc(!showDenomCalc)}
                  style={{
                    padding: '6px 12px',
                    fontSize: '0.8rem',
                    borderRadius: '6px',
                    border: '1px solid var(--border)',
                    backgroundColor: showDenomCalc ? 'rgba(16, 185, 129, 0.1)' : 'var(--bg-body)',
                    color: showDenomCalc ? '#10b981' : 'var(--text-muted)',
                    cursor: 'pointer',
                    fontWeight: 'bold',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px'
                  }}
                >
                  🧮 {showDenomCalc ? '收起紙鈔硬幣面額計算機' : '展開紙鈔硬幣面額計算機 (快速點鈔加總)'}
                </button>

                {showDenomCalc && (
                  <div style={{
                    marginTop: '10px',
                    padding: '14px',
                    backgroundColor: 'var(--bg-body)',
                    borderRadius: '10px',
                    border: '1px solid var(--border)',
                    display: 'grid',
                    gridTemplateColumns: 'repeat(4, 1fr)',
                    gap: '10px'
                  }}>
                    <div>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>千元 (1000)</span>
                      <input
                        type="number"
                        value={auditDenominations.d1000}
                        onChange={(e) => updateDenomAndSum('d1000', e.target.value)}
                        placeholder="張數"
                        style={{ width: '100%', padding: '6px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                      />
                    </div>
                    <div>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>五百 (500)</span>
                      <input
                        type="number"
                        value={auditDenominations.d500}
                        onChange={(e) => updateDenomAndSum('d500', e.target.value)}
                        placeholder="張數"
                        style={{ width: '100%', padding: '6px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                      />
                    </div>
                    <div>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>二百 (200)</span>
                      <input
                        type="number"
                        value={auditDenominations.d200}
                        onChange={(e) => updateDenomAndSum('d200', e.target.value)}
                        placeholder="張數"
                        style={{ width: '100%', padding: '6px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                      />
                    </div>
                    <div>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>百元 (100)</span>
                      <input
                        type="number"
                        value={auditDenominations.d100}
                        onChange={(e) => updateDenomAndSum('d100', e.target.value)}
                        placeholder="張數"
                        style={{ width: '100%', padding: '6px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                      />
                    </div>
                    <div>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>五十元 (50)</span>
                      <input
                        type="number"
                        value={auditDenominations.d50}
                        onChange={(e) => updateDenomAndSum('d50', e.target.value)}
                        placeholder="個數"
                        style={{ width: '100%', padding: '6px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                      />
                    </div>
                    <div>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>十元 (10)</span>
                      <input
                        type="number"
                        value={auditDenominations.d10}
                        onChange={(e) => updateDenomAndSum('d10', e.target.value)}
                        placeholder="個數"
                        style={{ width: '100%', padding: '6px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                      />
                    </div>
                    <div>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>五元 (5)</span>
                      <input
                        type="number"
                        value={auditDenominations.d5}
                        onChange={(e) => updateDenomAndSum('d5', e.target.value)}
                        placeholder="個數"
                        style={{ width: '100%', padding: '6px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                      />
                    </div>
                    <div>
                      <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>一元 (1)</span>
                      <input
                        type="number"
                        value={auditDenominations.d1}
                        onChange={(e) => updateDenomAndSum('d1', e.target.value)}
                        placeholder="個數"
                        style={{ width: '100%', padding: '6px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Real-time Discrepancy Preview Card */}
              <div style={{
                padding: '16px',
                borderRadius: '12px',
                backgroundColor: diff === 0 ? 'rgba(16, 185, 129, 0.1)' : (diff > 0 ? 'rgba(59, 130, 246, 0.1)' : 'rgba(239, 68, 68, 0.1)'),
                border: diff === 0 ? '2px solid #10b981' : (diff > 0 ? '2px solid #3b82f6' : '2px solid #ef4444'),
                marginBottom: '18px'
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                  <span style={{ fontSize: '0.9rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                    扣除備用金後實收現金：
                  </span>
                  <strong style={{ fontSize: '1.15rem', color: '#059669' }}>
                    NT$ {netActual.toLocaleString()}
                  </strong>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px dashed var(--border)', paddingTop: '8px' }}>
                  <span style={{ fontSize: '0.95rem', fontWeight: 'bold', color: 'var(--text-main)' }}>
                    核算差額 (實收 - 系統)：
                  </span>
                  <strong style={{
                    fontSize: '1.3rem',
                    fontWeight: '900',
                    color: diff === 0 ? '#10b981' : (diff > 0 ? '#2563eb' : '#ef4444')
                  }}>
                    {diff === 0 ? '✅ 帳實相符 ($0)' : (diff > 0 ? `📈 溢收 +NT$ ${diff.toLocaleString()}` : `📉 短少 -NT$ ${Math.abs(diff).toLocaleString()}`)}
                  </strong>
                </div>
              </div>

              {/* Auditor & Remarks */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: '12px', marginBottom: '20px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '4px' }}>
                    👤 盤點人員
                  </label>
                  <input
                    type="text"
                    value={auditAuditor}
                    onChange={(e) => setAuditAuditor(e.target.value)}
                    style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-muted)', marginBottom: '4px' }}>
                    📝 備註說明 (選填)
                  </label>
                  <input
                    type="text"
                    value={auditRemarks}
                    onChange={(e) => setAuditRemarks(e.target.value)}
                    placeholder="例: 找錯50元、備用金增補等"
                    style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-input)', color: 'var(--text-main)', fontSize: '0.85rem' }}
                  />
                </div>
              </div>

              {/* Submit Buttons */}
              <div style={{ display: 'flex', gap: '12px' }}>
                <button
                  type="button"
                  onClick={handleSaveCashAudit}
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
                    boxShadow: '0 4px 12px rgba(16, 185, 129, 0.4)'
                  }}
                >
                  ✓ 儲存現金盤點紀錄
                </button>
                <button
                  type="button"
                  onClick={() => setShowCashAuditModal(false)}
                  style={{
                    flex: 1,
                    padding: '14px',
                    fontSize: '0.95rem',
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

      {/* EDIT BOOKKEEPING ORDER MODAL */}
      {editingBookkeepingOrder && (
        <div style={{
          position: 'fixed',
          top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.6)',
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
            maxWidth: '520px',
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
                ✏️ 編輯當日流水帳單 (單號: {editingBookkeepingOrder.serialNum || editingBookkeepingOrder.id})
              </h3>
              <button 
                onClick={() => setEditingBookkeepingOrder(null)}
                style={{ border: 'none', background: 'none', fontSize: '1.2rem', cursor: 'pointer', color: 'var(--text-muted)' }}
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveBookkeepingOrderEdit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ display: 'flex', gap: '12px' }}>
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>實收金額 (NT$)</label>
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
              </div>

              <div style={{ display: 'flex', gap: '12px' }}>
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>顧客 / 桌號</label>
                  <input 
                    type="text" 
                    value={editOrderCust}
                    onChange={(e) => setEditOrderCust(e.target.value)}
                    placeholder="例: 3號桌 或 陳先生"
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
                  placeholder="特別說明或補註"
                  style={{ padding: '8px 10px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)' }}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>👤 經手收銀員</label>
                <input 
                  type="text" 
                  value={editOrderCashier}
                  onChange={(e) => setEditOrderCashier(e.target.value)}
                  placeholder="例: 店長 (Admin) 或 收銀員-小明"
                  style={{ padding: '8px 10px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-body)', color: 'var(--text-main)' }}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <label style={{ fontSize: '0.8rem', fontWeight: 'bold', color: 'var(--text-main)' }}>點餐品項明細調整：</label>
                  {editOrderItems.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        const calculated = editOrderItems.reduce((sum, it) => sum + (Number(it.price || it.totalPrice) || 0) * (it.quantity || 1), 0);
                        if (calculated > 0) setEditOrderTotal(String(calculated));
                      }}
                      style={{ fontSize: '0.72rem', color: 'var(--primary)', background: 'none', border: 'none', cursor: 'pointer', fontWeight: 'bold', textDecoration: 'underline' }}
                    >
                      🔄 依品項自動重算金額
                    </button>
                  )}
                </div>

                {editOrderItems.length === 0 ? (
                  <div style={{ padding: '12px', textAlign: 'center', backgroundColor: 'rgba(239, 68, 68, 0.08)', borderRadius: '6px', border: '1px dashed #ef4444', color: '#ef4444', fontSize: '0.8rem', fontWeight: 'bold' }}>
                    ⚠️ 目前無品項明細！請從下方選單挑選餐點加入訂單以補齊記錄。
                  </div>
                ) : (
                  editOrderItems.map((item, idx) => (
                    <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: '8px', backgroundColor: 'var(--bg-body)', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)' }}>
                      <span style={{ flex: 1, fontSize: '0.8rem', fontWeight: 'bold' }}>
                        {item.name} {item.price ? <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>(NT$ {item.price})</span> : ''}
                      </span>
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
                            setEditOrderItems(editOrderItems.filter((_, i) => i !== idx));
                          }}
                          style={{ marginLeft: '4px', border: 'none', background: 'none', color: '#ef4444', cursor: 'pointer', fontSize: '0.85rem' }}
                          title="移除此品項"
                        >
                          🗑️
                        </button>
                      </div>
                    </div>
                  ))
                )}

                {/* Add Item to Order tool */}
                <div style={{ display: 'flex', gap: '6px', alignItems: 'center', backgroundColor: 'var(--bg-body)', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)', marginTop: '4px' }}>
                  <select
                    value={editAddItemName}
                    onChange={(e) => setEditAddItemName(e.target.value)}
                    style={{ flex: 1, padding: '6px 8px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)' }}
                  >
                    <option value="">-- ➕ 選擇餐點補登或追加 --</option>
                    {(menuItems || []).filter(m => m.category !== 'settings' && m.price > 0).map(m => (
                      <option key={m.id} value={m.name}>
                        {m.name} (NT$ {m.price})
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    min="1"
                    value={editAddItemQty}
                    onChange={(e) => setEditAddItemQty(Math.max(1, parseInt(e.target.value) || 1))}
                    style={{ width: '48px', padding: '6px', fontSize: '0.8rem', borderRadius: '4px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-card)', color: 'var(--text-main)', textAlign: 'center' }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (!editAddItemName) return;
                      const matched = (menuItems || []).find(m => m.name === editAddItemName);
                      const unitPrice = matched ? Number(matched.price) : 0;
                      const newItem = {
                        name: editAddItemName,
                        quantity: Number(editAddItemQty) || 1,
                        price: unitPrice,
                        totalPrice: unitPrice * (Number(editAddItemQty) || 1)
                      };
                      const nextItems = [...editOrderItems, newItem];
                      setEditOrderItems(nextItems);
                      
                      // Auto-update total if current total is 0 or matches previous items sum
                      const newSum = nextItems.reduce((sum, it) => sum + (Number(it.price || it.totalPrice) || 0) * (it.quantity || 1), 0);
                      if (Number(editOrderTotal) === 0) {
                        setEditOrderTotal(String(newSum));
                      }

                      setEditAddItemName('');
                      setEditAddItemQty(1);
                    }}
                    style={{ padding: '6px 12px', fontSize: '0.8rem', borderRadius: '4px', border: 'none', backgroundColor: '#10b981', color: 'white', fontWeight: 'bold', cursor: 'pointer', whiteSpace: 'nowrap' }}
                  >
                    ➕ 加入品項
                  </button>
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '14px', borderTop: '1px solid var(--border)', paddingTop: '14px' }}>
                <button
                  type="button"
                  onClick={() => setEditingBookkeepingOrder(null)}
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

      {/* EDIT INVENTORY ITEM SETTINGS MODAL */}
      {editingInvItem && (
        <div className="modal-backdrop" style={{ zIndex: 1100 }}>
          <div className="modal-content" style={{ maxWidth: '400px', padding: '24px', borderRadius: '16px', boxSizing: 'border-box', textAlign: 'left' }}>
            <div className="modal-header" style={{ padding: 0, borderBottom: 'none', marginBottom: '16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ fontSize: '1.1rem', fontWeight: 'bold', margin: 0 }}>
                ✏️ 編輯物料設定
              </h3>
              <button className="close-btn" style={{ background: 'none', border: 'none', fontSize: '1.5rem', cursor: 'pointer', color: 'var(--text-muted)' }} onClick={() => setEditingInvItem(null)}>&times;</button>
            </div>
            
            <form onSubmit={handleSaveInvItemSettings} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>物料名稱</label>
                <input 
                  type="text"
                  disabled
                  value={editingInvItem.name}
                  style={{ padding: '8px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', color: 'var(--text-muted)', backgroundColor: 'var(--bg-input)' }}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>物料單位</label>
                <input 
                  type="text"
                  required
                  placeholder="如: 斤, 個, 包, 罐"
                  value={editInvUnit}
                  onChange={(e) => setEditInvUnit(e.target.value)}
                  style={{ padding: '8px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>安全警戒值</label>
                <input 
                  type="number"
                  required
                  min="0"
                  placeholder="低於此值會顯示黃色偏低警告"
                  value={editInvMinStock}
                  onChange={(e) => setEditInvMinStock(e.target.value)}
                  style={{ padding: '8px', fontSize: '0.85rem', borderRadius: '6px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                />
              </div>

              <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end', marginTop: '12px' }}>
                <button 
                  type="button"
                  onClick={() => setEditingInvItem(null)}
                  style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-main)', cursor: 'pointer' }}
                >
                  取消
                </button>
                <button 
                  type="submit"
                  style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '6px', border: 'none', backgroundColor: 'var(--primary)', color: 'white', fontWeight: 'bold', cursor: 'pointer' }}
                >
                  💾 儲存設定
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* LINE Notify & Messaging API Settings Modal */}
      {showLineSettingsModal && (
        <div className="modal-backdrop" style={{ zIndex: 1100 }}>
          <div className="modal-content" style={{ maxWidth: '460px', padding: '24px', borderRadius: '16px', boxSizing: 'border-box' }}>
            <div className="modal-header" style={{ padding: 0, borderBottom: 'none', marginBottom: '16px' }}>
              <h3 style={{ color: '#06c755', display: 'flex', alignItems: 'center', gap: '6px', margin: 0 }}>
                💬 LINE 點餐通知發送設定
              </h3>
              <button className="close-btn" style={{ position: 'absolute', right: '16px', top: '16px' }} onClick={() => setShowLineSettingsModal(false)}>&times;</button>
            </div>
            
            <div style={{ display: 'flex', gap: '10px', marginBottom: '16px' }}>
              <button 
                type="button" 
                onClick={() => setLineSettingsType('bot')}
                style={{
                  flex: 1, padding: '8px', fontSize: '0.75rem', fontWeight: 'bold', borderRadius: '8px', border: '2px solid',
                  borderColor: lineSettingsType === 'bot' ? '#06c755' : 'var(--border)',
                  backgroundColor: lineSettingsType === 'bot' ? 'rgba(6, 199, 85, 0.05)' : 'transparent',
                  color: lineSettingsType === 'bot' ? '#06c755' : 'var(--text-main)', cursor: 'pointer'
                }}
              >
                🤖 LINE 官方帳號 Bot
              </button>
              <button 
                type="button" 
                onClick={() => setLineSettingsType('notify')}
                style={{
                  flex: 1, padding: '8px', fontSize: '0.75rem', fontWeight: 'bold', borderRadius: '8px', border: '2px solid',
                  borderColor: lineSettingsType === 'notify' ? '#06c755' : 'var(--border)',
                  backgroundColor: lineSettingsType === 'notify' ? 'rgba(6, 199, 85, 0.05)' : 'transparent',
                  color: lineSettingsType === 'notify' ? '#06c755' : 'var(--text-main)', cursor: 'pointer'
                }}
              >
                🔔 LINE Notify (舊版)
              </button>
            </div>

            {lineSettingsType === 'bot' ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', lineHeight: '1.4', margin: 0 }}>
                  使用官方 LINE Messaging API 發送通知。每月提供 200 則免費額度。
                </p>
                <div className="form-group" style={{ display: 'flex', flexDirection: 'column', gap: '4px', textAlign: 'left' }}>
                  <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>1. LINE Access Token (長期存取權杖)</label>
                  <textarea 
                    rows="3"
                    placeholder="請輸入長期存取權杖 (Channel Access Token)"
                    value={lineBotAccessToken}
                    onChange={(e) => setLineBotAccessToken(e.target.value.trim())}
                    style={{ fontSize: '0.75rem', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                  />
                </div>
                <div className="form-group" style={{ display: 'flex', flexDirection: 'column', gap: '4px', textAlign: 'left' }}>
                  <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>2. 您的 LINE User ID (接收通知對象)</label>
                  <input 
                    type="text" 
                    placeholder="例: U1234567890abcdef..."
                    value={lineBotUserId}
                    onChange={(e) => setLineBotUserId(e.target.value.trim())}
                    style={{ fontSize: '0.75rem', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                  />
                  <span style={{ fontSize: '0.65rem', color: 'var(--text-muted)' }}>
                    可在 LINE Developers 後台「Messaging API」最下方的 "Your user ID" 中找到。
                  </span>
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', lineHeight: '1.4', margin: 0 }}>
                  ⚠️ LINE Notify 服務將於 2025 年 4 月停用，請盡快轉移至 LINE Bot。
                </p>
                <div className="form-group" style={{ display: 'flex', flexDirection: 'column', gap: '4px', textAlign: 'left' }}>
                  <label style={{ fontSize: '0.75rem', fontWeight: 'bold' }}>LINE Notify Access Token</label>
                  <input 
                    type="text" 
                    placeholder="請貼上您的 LINE Notify Token"
                    value={lineNotifyToken}
                    onChange={(e) => setLineNotifyToken(e.target.value.trim())}
                    style={{ fontSize: '0.75rem', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)', color: 'var(--text-main)', backgroundColor: 'var(--bg-card)' }}
                  />
                </div>
              </div>
            )}

            <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end', marginTop: '20px', borderTop: '1px solid var(--border)', paddingTop: '12px' }}>
              <button 
                onClick={() => setShowLineSettingsModal(false)}
                style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-main)', cursor: 'pointer' }}
              >
                取消
              </button>
              <button 
                onClick={async () => {
                  const settingsObj = {
                    type: lineSettingsType,
                    channelAccessToken: lineBotAccessToken,
                    userId: lineBotUserId,
                    notifyToken: lineNotifyToken
                  };
                  const { error } = await supabase.from('menu_items').upsert({
                    id: 9999,
                    name: 'SYSTEM_SETTING_LINE_TOKEN',
                    description: JSON.stringify(settingsObj),
                    price: 0,
                    category: 'settings',
                    image: ''
                  });
                  if (error) {
                    alert("LINE 設定儲存失敗：" + error.message);
                  } else {
                    alert("LINE 通知密鑰儲存與雲端同步成功！");
                    setShowLineSettingsModal(false);
                  }
                }}
                style={{ padding: '8px 16px', fontSize: '0.8rem', borderRadius: '6px', border: 'none', backgroundColor: '#06c755', color: 'white', fontWeight: 'bold', cursor: 'pointer' }}
              >
                💾 儲存並同步雲端
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 🐼 foodpanda (熊貓外送) CSV 匯入確認預覽彈窗 */}
      {showPandaModal && (
        <div className="modal-overlay" style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.65)',
          backdropFilter: 'blur(3px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 9999,
          padding: '16px'
        }}>
          <div className="modal-content" style={{
            maxWidth: '900px',
            width: '100%',
            maxHeight: '90vh',
            display: 'flex',
            flexDirection: 'column',
            padding: '24px',
            borderRadius: '16px',
            backgroundColor: 'var(--bg-card)',
            color: 'var(--text-main)',
            boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.3), 0 10px 10px -5px rgba(0, 0, 0, 0.2)',
            boxSizing: 'border-box'
          }}>
            {/* Header */}
            <div style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              borderBottom: '1px solid var(--border)',
              paddingBottom: '14px',
              marginBottom: '16px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '1.5rem' }}>🐼</span>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.2rem', fontWeight: '900', color: '#D70F64' }}>
                    foodpanda 熊貓外送報表匯入與對帳
                  </h3>
                  <p style={{ margin: 0, fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                    預覽 CSV 訂單明細，確認後自動將「店家實收金額」批次寫入雲端營收帳本
                  </p>
                </div>
              </div>
              <button 
                type="button"
                onClick={() => setShowPandaModal(false)}
                style={{
                  background: 'transparent',
                  border: 'none',
                  fontSize: '1.4rem',
                  cursor: 'pointer',
                  color: 'var(--text-muted)'
                }}
              >
                &times;
              </button>
            </div>

            {/* Stat Summary Cards */}
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
              gap: '12px',
              marginBottom: '16px'
            }}>
              <div style={{ padding: '12px', borderRadius: '10px', backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)' }}>
                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>📦 訂單總筆數</span>
                <div style={{ fontSize: '1.25rem', fontWeight: '900', color: 'var(--text-main)', marginTop: '4px' }}>
                  {pandaImportStats.totalRows} 筆
                </div>
                <div style={{ fontSize: '0.7rem', color: '#10b981', marginTop: '2px' }}>
                  待匯入: <strong>{pandaImportStats.newOrders}</strong> 筆 {pandaImportStats.existingOrders > 0 && <span style={{ color: 'var(--text-muted)' }}>(已存在: {pandaImportStats.existingOrders} 筆)</span>}
                </div>
              </div>

              <div style={{ padding: '12px', borderRadius: '10px', backgroundColor: 'rgba(215, 15, 100, 0.06)', border: '1px solid rgba(215, 15, 100, 0.25)' }}>
                <span style={{ fontSize: '0.72rem', color: '#D70F64', fontWeight: 'bold' }}>💰 店家預計營收 (實收入帳)</span>
                <div style={{ fontSize: '1.25rem', fontWeight: '900', color: '#D70F64', marginTop: '4px' }}>
                  NT$ {pandaImportStats.totalNet.toLocaleString()}
                </div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                  以 CSV「預計營收」為準（計入營業額）
                </div>
              </div>

              <div style={{ padding: '12px', borderRadius: '10px', backgroundColor: 'var(--bg-body)', border: '1px solid var(--border)' }}>
                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 'bold' }}>🛒 顧客結帳原額 (小計)</span>
                <div style={{ fontSize: '1.25rem', fontWeight: '900', color: 'var(--text-main)', marginTop: '4px' }}>
                  NT$ {pandaImportStats.totalSubtotal.toLocaleString()}
                </div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                  原價小計（僅供參考，不計入營收）
                </div>
              </div>

              <div style={{ padding: '12px', borderRadius: '10px', backgroundColor: 'rgba(239, 68, 68, 0.05)', border: '1px solid rgba(239, 68, 68, 0.2)' }}>
                <span style={{ fontSize: '0.72rem', color: '#ef4444', fontWeight: 'bold' }}>🏷️ 平台佣金抽成</span>
                <div style={{ fontSize: '1.25rem', fontWeight: '900', color: '#ef4444', marginTop: '4px' }}>
                  -NT$ {pandaImportStats.totalComm.toLocaleString()}
                </div>
                <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                  foodpanda 抽成費用
                </div>
              </div>
            </div>

            {/* Information Notice */}
            <div style={{
              padding: '10px 14px',
              borderRadius: '8px',
              backgroundColor: 'rgba(59, 130, 246, 0.08)',
              border: '1px solid rgba(59, 130, 246, 0.25)',
              fontSize: '0.75rem',
              color: '#1e40af',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: '14px',
              flexWrap: 'wrap',
              gap: '6px'
            }}>
              <span>
                💡 <strong>對帳說明：</strong>系統將自動比對單號略過重複訂單。代入報表的金額為 CSV <strong>「預計營收」</strong>（店家實際入帳金額，絕非未扣款之小計），並獨立歸類於熊貓外送統計，不影響現金收銀抽屜。
              </span>
              {pandaImportStats.dateRange && (
                <span style={{ fontWeight: 'bold', color: '#2563eb' }}>
                  📅 日期範圍: {pandaImportStats.dateRange}
                </span>
              )}
            </div>

            {/* Scrollable Preview Table */}
            <div style={{
              flex: 1,
              overflowY: 'auto',
              border: '1px solid var(--border)',
              borderRadius: '8px',
              marginBottom: '16px'
            }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem', textAlign: 'left' }}>
                <thead style={{ position: 'sticky', top: 0, backgroundColor: 'var(--bg-input)', zIndex: 1, borderBottom: '1px solid var(--border)' }}>
                  <tr>
                    <th style={{ padding: '8px 10px' }}>狀態</th>
                    <th style={{ padding: '8px 10px' }}>熊貓單號</th>
                    <th style={{ padding: '8px 10px' }}>接收時間</th>
                    <th style={{ padding: '8px 10px', textAlign: 'right' }}>小計 (參考原價)</th>
                    <th style={{ padding: '8px 10px', textAlign: 'right' }}>平台佣金</th>
                    <th style={{ padding: '8px 10px', textAlign: 'right' }}>預計營收 (實收)</th>
                    <th style={{ padding: '8px 10px' }}>餐點品項明細</th>
                  </tr>
                </thead>
                <tbody>
                  {pandaPreviewData.map((c, idx) => (
                    <tr 
                      key={idx} 
                      style={{ 
                        borderBottom: '1px solid var(--border)',
                        backgroundColor: c.isExisting ? 'rgba(100, 116, 139, 0.05)' : (c.isCanceled ? 'rgba(239, 68, 68, 0.04)' : 'transparent')
                      }}
                    >
                      <td style={{ padding: '8px 10px', whiteSpace: 'nowrap' }}>
                        {c.isExisting ? (
                          <span style={{ padding: '2px 6px', borderRadius: '4px', fontSize: '0.7rem', backgroundColor: '#e2e8f0', color: '#64748b', fontWeight: 'bold' }}>
                            已存在 (略過)
                          </span>
                        ) : c.isCanceled ? (
                          <span style={{ padding: '2px 6px', borderRadius: '4px', fontSize: '0.7rem', backgroundColor: '#fee2e2', color: '#dc2626', fontWeight: 'bold' }}>
                            已取消
                          </span>
                        ) : (
                          <span style={{ padding: '2px 6px', borderRadius: '4px', fontSize: '0.7rem', backgroundColor: '#dcfce7', color: '#16a34a', fontWeight: 'bold' }}>
                            ✓ 待匯入
                          </span>
                        )}
                      </td>
                      <td style={{ padding: '8px 10px', fontWeight: 'bold', color: '#D70F64', whiteSpace: 'nowrap' }}>
                        {c.orderNumber}
                      </td>
                      <td style={{ padding: '8px 10px', whiteSpace: 'nowrap', color: 'var(--text-muted)' }}>
                        {c.timeStr}
                      </td>
                      <td style={{ padding: '8px 10px', textAlign: 'right', color: 'var(--text-muted)' }}>
                        NT$ {c.subtotal}
                      </td>
                      <td style={{ padding: '8px 10px', textAlign: 'right', color: '#ef4444' }}>
                        -NT$ {c.commission}
                      </td>
                      <td style={{ padding: '8px 10px', textAlign: 'right', fontWeight: 'bold', color: '#D70F64' }}>
                        NT$ {c.netPayout}
                      </td>
                      <td style={{ padding: '8px 10px', fontSize: '0.73rem' }}>
                        {c.cart.length > 0 ? (
                          c.cart.map((item, i) => (
                            <span key={i} style={{ display: 'inline-block', marginRight: '6px' }}>
                              {item.name} x{item.quantity}
                            </span>
                          ))
                        ) : (
                          <span style={{ color: 'var(--text-muted)' }}>{c.rawItems || '(無品項明細)'}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Footer Action Buttons */}
            <div style={{
              display: 'flex',
              justifyContent: 'flex-end',
              gap: '12px',
              borderTop: '1px solid var(--border)',
              paddingTop: '14px'
            }}>
              <button
                type="button"
                onClick={() => setShowPandaModal(false)}
                disabled={isImportingPanda}
                style={{
                  padding: '8px 18px',
                  borderRadius: '6px',
                  border: '1px solid var(--border)',
                  backgroundColor: 'transparent',
                  color: 'var(--text-main)',
                  fontWeight: 'bold',
                  fontSize: '0.85rem',
                  cursor: isImportingPanda ? 'not-allowed' : 'pointer'
                }}
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleConfirmImportPanda}
                disabled={isImportingPanda || pandaImportStats.newOrders === 0}
                style={{
                  padding: '8px 24px',
                  borderRadius: '6px',
                  border: 'none',
                  backgroundColor: (isImportingPanda || pandaImportStats.newOrders === 0) ? '#9ca3af' : '#D70F64',
                  color: 'white',
                  fontWeight: 'bold',
                  fontSize: '0.85rem',
                  cursor: (isImportingPanda || pandaImportStats.newOrders === 0) ? 'not-allowed' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                  boxShadow: (isImportingPanda || pandaImportStats.newOrders === 0) ? 'none' : '0 2px 8px rgba(215, 15, 100, 0.35)'
                }}
              >
                {isImportingPanda ? (
                  <span>⏳ 正在寫入雲端中...</span>
                ) : (
                  <span>🚀 確認匯入 ({pandaImportStats.newOrders} 筆新訂單)</span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ✏️ 編輯進貨紀錄 Modal */}
      {showEditPurchaseModal && editingPurchase && (
        <div style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.65)',
          zIndex: 9999,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '16px'
        }}>
          <div style={{
            backgroundColor: 'var(--bg-card)',
            color: 'var(--text-main)',
            borderRadius: '12px',
            maxWidth: '520px',
            width: '100%',
            padding: '24px',
            boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.3)',
            border: '1px solid var(--border)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', borderBottom: '1px solid var(--border)', paddingBottom: '10px' }}>
              <h3 style={{ margin: 0, fontSize: '1.15rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span>✏️</span> 編輯進貨紀錄 (變動成本)
              </h3>
              <button 
                onClick={() => { setShowEditPurchaseModal(false); setEditingPurchase(null); }}
                style={{ background: 'none', border: 'none', fontSize: '1.2rem', cursor: 'pointer', color: 'var(--text-muted)' }}
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveEditPurchase} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 'bold', marginBottom: '4px', color: 'var(--text-muted)' }}>
                    📅 進貨日期
                  </label>
                  <input
                    type="date"
                    required
                    value={editPurchaseDate}
                    onChange={(e) => setEditPurchaseDate(e.target.value)}
                    style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-main)', color: 'var(--text-main)', boxSizing: 'border-box' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 'bold', marginBottom: '4px', color: 'var(--text-muted)' }}>
                    🏢 廠商名稱
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="例: 肉商-大成"
                    value={editPurchaseVendor}
                    onChange={(e) => setEditPurchaseVendor(e.target.value)}
                    style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-main)', color: 'var(--text-main)', boxSizing: 'border-box' }}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 'bold', marginBottom: '4px', color: 'var(--text-muted)' }}>
                    🥩 品項名稱
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="例: 大腸 / 麵線"
                    value={editPurchaseItemName}
                    onChange={(e) => setEditPurchaseItemName(e.target.value)}
                    style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-main)', color: 'var(--text-main)', boxSizing: 'border-box' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 'bold', marginBottom: '4px', color: 'var(--text-muted)' }}>
                    ⚖️ 數量 / 重量
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="例: 10斤 / 5包"
                    value={editPurchaseQty}
                    onChange={(e) => setEditPurchaseQty(e.target.value)}
                    style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-main)', color: 'var(--text-main)', boxSizing: 'border-box' }}
                  />
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 'bold', marginBottom: '4px', color: 'var(--text-muted)' }}>
                    💰 支出金額 (NT$)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    required
                    placeholder="例: 1200"
                    value={editPurchaseCost}
                    onChange={(e) => setEditPurchaseCost(e.target.value)}
                    style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-main)', color: 'var(--text-main)', boxSizing: 'border-box', fontWeight: 'bold' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 'bold', marginBottom: '4px', color: 'var(--text-muted)' }}>
                    💳 付款狀態
                  </label>
                  <select
                    value={editPurchaseStatus}
                    onChange={(e) => setEditPurchaseStatus(e.target.value)}
                    style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-main)', color: 'var(--text-main)', boxSizing: 'border-box' }}
                  >
                    <option value="paid">🟢 已付款</option>
                    <option value="unpaid">🔴 未付款 (月結/待付)</option>
                  </select>
                </div>
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 'bold', marginBottom: '4px', color: 'var(--text-muted)' }}>
                  📝 到貨品質備註 (選填)
                </label>
                <input
                  type="text"
                  placeholder="例: 品質特優、有少量破損等"
                  value={editPurchaseQualityNote}
                  onChange={(e) => setEditPurchaseQualityNote(e.target.value)}
                  style={{ width: '100%', padding: '8px 10px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'var(--bg-main)', color: 'var(--text-main)', boxSizing: 'border-box' }}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '10px', borderTop: '1px solid var(--border)', paddingTop: '14px' }}>
                <button
                  type="button"
                  onClick={() => { setShowEditPurchaseModal(false); setEditingPurchase(null); }}
                  style={{ padding: '8px 18px', borderRadius: '6px', border: '1px solid var(--border)', backgroundColor: 'transparent', color: 'var(--text-main)', cursor: 'pointer', fontSize: '0.85rem' }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  style={{ padding: '8px 22px', borderRadius: '6px', border: 'none', backgroundColor: '#2563eb', color: 'white', fontWeight: 'bold', cursor: 'pointer', fontSize: '0.85rem', boxShadow: '0 2px 6px rgba(37,99,235,0.35)' }}
                >
                  💾 儲存修改
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}