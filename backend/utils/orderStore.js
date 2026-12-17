const { v4: uuidv4 } = require('uuid');
const kv = require('./kvStore');

const KEY = 'orders';

async function loadOrders() {
  return kv.getJSON(KEY, []);
}

async function saveOrders(orders) {
  return kv.setJSON(KEY, orders);
}

// Kurye adresi alanları (kurye firmasının panelindeki sırayla) — sadece bilinen alanlar, kısa metin olarak saklanır
const ADDRESS_FIELDS = { il: 40, ilce: 40, mahalle: 60, sokak: 80, binaNo: 15, kat: 10, daire: 10, tarif: 120 };
function sanitizeAddressDetail(detail) {
  if (!detail || typeof detail !== 'object') return null;
  const clean = {};
  for (const [key, max] of Object.entries(ADDRESS_FIELDS)) {
    clean[key] = String(detail[key] == null ? '' : detail[key]).trim().slice(0, max);
  }
  return clean.mahalle || clean.sokak || clean.binaNo ? clean : null;
}

async function createOrder(data) {
  const orders = await loadOrders();
  const order = {
    id: uuidv4(),
    items: data.items,
    customerName: data.customerName,
    phone: data.phone,
    deliveryType: data.deliveryType,
    address: data.address || null,
    addressDetail: data.deliveryType === 'kurye' ? sanitizeAddressDetail(data.addressDetail) : null,
    total: data.total,
    paymentMethod: data.paymentMethod || 'card',
    paymentStatus: data.paymentMethod === 'store' ? 'magazada-odenecek' : 'bekliyor',
    orderStatus: 'yeni',
    orderIntensity: data.orderIntensity || 'normal',
    orderExtraShot: !!data.orderExtraShot,
    orderNote: data.orderNote || '',
    createdAt: new Date().toISOString(),
  };
  orders.unshift(order);
  await saveOrders(orders);
  return order;
}

async function updateOrderStatus(id, orderStatus) {
  const orders = await loadOrders();
  const order = orders.find((o) => o.id === id);
  if (!order) return null;
  order.orderStatus = orderStatus;
  await saveOrders(orders);
  return order;
}

module.exports = { loadOrders, saveOrders, createOrder, updateOrderStatus };
