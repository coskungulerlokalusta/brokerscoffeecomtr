// Sunucu tarafı fiyat hesabı testi: istemcinin gönderdiği fiyatlar yok sayılmalı.
// Çalıştır: node scripts/test-server-pricing.js
// Veritabanı gerekmez — kvStore bellekte taklit edilir, ödeme sağlayıcıları stub'lanır.
const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
const store = new Map();
require.cache[require.resolve(path.join(root, 'backend/utils/kvStore'))] = {
  id: 'kvStore', loaded: true,
  exports: {
    getJSON: async (key, def) => (store.has(key) ? JSON.parse(store.get(key)) : def),
    setJSON: async (key, value) => { store.set(key, JSON.stringify(value)); return value; },
  },
};

// Route'lar require edilmeden önce dış bağımlılıkları stub'la
const appConfig = require(path.join(root, 'backend/utils/appConfig'));
appConfig.requireOrderingOpen = (req, res, next) => next();
const orderNotify = require(path.join(root, 'backend/utils/orderNotify'));
orderNotify.notifyNewOrder = () => {};
const paynet = require(path.join(root, 'backend/utils/paynet'));
paynet.getPublishableKey = async () => 'pk_test';
paynet.createCheckoutToken = ({ amount }) => `tok-${amount}`;
const multinet = require(path.join(root, 'backend/utils/multinet'));
multinet.build3DPaymentForm = async ({ amount }) => `<form data-amount="${amount}"></form>`;
const pluxee = require(path.join(root, 'backend/utils/pluxee'));
let pluxeeAmount = null;
pluxee.makePayment = async ({ amount }) => { pluxeeAmount = amount; return { success: true, rrn: 'rrn1' }; };

const express = require('express');
const cookieParser = require('cookie-parser');
const { calculateDiscount, priceItems, CartError } = require(path.join(root, 'backend/utils/discountCalc'));
const settings = require(path.join(root, 'backend/utils/settings'));

const PRODUCTS = [
  { id: 'latte', name: 'Latte', category: 'Sıcak İçecekler', sizes: [{ label: 'Küçük', price: 100 }, { label: 'Büyük', price: 140, staffPrice: 90 }] },
  { id: 'kruvasan', name: 'Kruvasan', category: 'Kruvasanlar', sizes: [{ label: null, price: 80 }] },
  { id: 'gizli', name: 'Gizli', category: 'Pasta', sizes: [{ label: null, price: 50 }], hiddenFor: { customer: true, staff: false } },
];

async function reset() {
  store.clear();
  store.set('products', JSON.stringify(PRODUCTS));
  const s = await settings.loadSettings();
  await settings.saveSettings({ ...s, extraShotPrice: 15, deliveryFeeTiers: [{ threshold: 0, fee: 150 }, { threshold: 750, fee: 0 }], staffDiscountByGroup: { kahve_icecek: 20, pasta: 10, sise_icecek: 0 } });
}

// Müşteri sepeti (fiyatlar kurcalanmış: hepsi 1 TL)
const tampered = [
  { productId: 'latte', name: 'Latte', size: 'Büyük', price: 1, qty: 2, extraShot: true },
  { productId: 'kruvasan', name: 'Kruvasan', size: null, price: 1, qty: 1 },
];
// Gerçek: (140+15)*2 + 80 = 390
const EXPECTED_SUBTOTAL = 390;

async function unitTests() {
  await reset();
  const r = await calculateDiscount(tampered, false);
  assert.strictEqual(r.subtotal, EXPECTED_SUBTOTAL);
  assert.strictEqual(r.total, EXPECTED_SUBTOTAL);
  assert.strictEqual(r.items[0].price, 155);
  assert.strictEqual(r.items[1].price, 80);

  // Personel: Latte Büyük staffPrice 90 → (140-90)*2 = 100 indirim, ekstra shot tam ücret;
  // Kruvasan %10 grup indirimi → 8. Toplam 390 - 108 = 282
  const st = await calculateDiscount(tampered, true);
  assert.strictEqual(st.subtotal, EXPECTED_SUBTOTAL);
  assert.strictEqual(st.discountAmount, 108);
  assert.strictEqual(st.total, 282);
  // Latte Küçük → grup %20 indirim: 100*0.2 = 20
  const st2 = await calculateDiscount([{ productId: 'latte', size: 'Küçük', price: 0, qty: 1 }], true);
  assert.strictEqual(st2.total, 80);

  // Geçersiz adetler
  for (const qty of [0, -1, 1.5, 51, 'abc', null]) {
    await assert.rejects(priceItems([{ productId: 'latte', size: 'Küçük', qty }]), CartError, `qty=${qty}`);
  }
  // Bilinmeyen boy
  await assert.rejects(priceItems([{ productId: 'latte', size: 'Dev', qty: 1 }]), (e) => e instanceof CartError && /boy/.test(e.message));
  await assert.rejects(priceItems([{ productId: 'latte', size: null, qty: 1 }]), CartError);
  // Kurye ücreti kademeleri (ödeme sayfasıyla aynı kural)
  const cfg = await settings.loadSettings();
  assert.strictEqual(settings.calculateDeliveryFee(390, 'kurye', cfg), 150);
  assert.strictEqual(settings.calculateDeliveryFee(750, 'kurye', cfg), 0);
  assert.strictEqual(settings.calculateDeliveryFee(390, 'gelal', cfg), 0);
  console.log('✓ calculateDiscount / priceItems / calculateDeliveryFee');
}

async function routeTests() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api/orders', require(path.join(root, 'backend/routes/orders')));
  app.use('/api/payment', require(path.join(root, 'backend/routes/payment')));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (url, body) => {
    const res = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const order = { items: tampered, customerName: 'Test', phone: '5550000000', deliveryType: 'gelal', orderExtraShot: true };
  const lastOrder = () => JSON.parse(store.get('orders'))[0];
  // Ürün satırları 390 + sipariş geneli ekstra shot 15 = 405
  const EXPECTED_TOTAL = 405;

  try {
    await reset();
    let r = await post('/api/payment/preview-discount', { items: tampered });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.subtotal, EXPECTED_SUBTOTAL);
    assert.strictEqual(r.body.total, EXPECTED_SUBTOTAL);

    r = await post('/api/orders', order);
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.total, EXPECTED_TOTAL);
    assert.deepStrictEqual(lastOrder().items.map((i) => i.price), [155, 80]);

    r = await post('/api/payment/init', { ...order, total: 1 });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.amount, EXPECTED_TOTAL);
    assert.strictEqual(lastOrder().total, EXPECTED_TOTAL);
    assert.strictEqual(lastOrder().items[0].price, 155);

    r = await post('/api/payment/multinet/init', order);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.htmlContent.includes(`data-amount="${EXPECTED_TOTAL}"`));
    assert.strictEqual(lastOrder().total, EXPECTED_TOTAL);

    r = await post('/api/payment/pluxee/init', { ...order, pluxeeGsm: '5550000000', pluxeeOtp: '1234' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(pluxeeAmount, EXPECTED_TOTAL);
    assert.strictEqual(lastOrder().items[1].price, 80);

    // Kurye: 390 < 750 → +150
    r = await post('/api/orders', { ...order, deliveryType: 'kurye' });
    assert.strictEqual(r.body.total, EXPECTED_TOTAL + 150);

    // Geçersiz istekler → 400 (Türkçe mesaj), sipariş oluşmaz
    const before = JSON.parse(store.get('orders')).length;
    for (const url of ['/api/orders', '/api/payment/init', '/api/payment/multinet/init', '/api/payment/pluxee/init', '/api/payment/preview-discount']) {
      const extra = url.includes('pluxee') ? { pluxeeGsm: '5550000000', pluxeeOtp: '1234' } : {};
      r = await post(url, { ...order, ...extra, items: [{ productId: 'latte', size: 'Dev', qty: 1, price: 1 }] });
      assert.strictEqual(r.status, 400, url);
      assert.match(r.body.error, /boy/);
      r = await post(url, { ...order, ...extra, items: [{ productId: 'latte', size: 'Küçük', qty: -3, price: 100 }] });
      assert.strictEqual(r.status, 400, url);
      assert.match(r.body.error, /adet/);
    }
    // PR #16: gizli ürün kontrolü hâlâ çalışıyor
    r = await post('/api/orders', { ...order, items: [{ productId: 'gizli', name: 'Gizli', qty: 1, price: 1 }] });
    assert.strictEqual(r.status, 400);
    assert.match(r.body.error, /satışta değil/);
    assert.strictEqual(JSON.parse(store.get('orders')).length, before);
    console.log('✓ /api/orders, /api/payment/init, /multinet/init, /pluxee/init, /preview-discount');
  } finally {
    server.close();
  }
}

(async () => {
  await unitTests();
  await routeTests();
  console.log('Tüm testler geçti.');
  process.exit(0); // içe aktarılan modüllerdeki zamanlayıcılar süreci açık tutmasın
})().catch((err) => { console.error(err); process.exit(1); });
