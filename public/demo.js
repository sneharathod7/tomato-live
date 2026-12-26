// Plays every role in a small dinner rush through the public API, and draws the result.
const RIDERS = 14;
const ORDERS = 24;
const CITY = { lat: 12.9716, lng: 77.5946 };
const VIEW_METERS = 6400;
const TICK_MS = 250;
const METERS_PER_TICK = 45; // about 30 times real speed
const PING_EVERY_MS = 1500;

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const COS = Math.cos((CITY.lat * Math.PI) / 180);
const toMeters = (p) => ({ x: (p.lng - CITY.lng) * 111320 * COS, y: (p.lat - CITY.lat) * 111320 });
const toPoint = (m) => ({ lat: CITY.lat + m.y / 111320, lng: CITY.lng + m.x / (111320 * COS) });

const state = { kitchens: [], riders: [], orders: new Map(), waits: [], selected: null, running: false };

async function api(method, path, token, body, headers = {}) {
  const res = await fetch(path, {
    method,
    headers: { ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body && JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw Object.assign(new Error(json.error?.message ?? 'Request failed'), { status: res.status });
  return json;
}
const setStatus = (order, token, status) => api('POST', `/api/orders/${order.id}/status`, token, { status });

/* The rush */

async function startRush() {
  $('start').disabled = true;
  $('start').textContent = 'Rush under way';
  $('message').textContent = '';
  Object.assign(state, { kitchens: [], riders: [], orders: new Map(), waits: [], running: true });
  selectOrder(null);
  try {
    const actors = await api('POST', '/api/eval/actors', null, { riders: RIDERS, restaurants: 5, customers: 8, near: CITY });
    state.kitchens = actors.restaurants.map((k) => ({ ...k, ...toMeters(k) }));
    state.riders = actors.riders.map((r) => ({ ...r, x: (Math.random() - 0.5) * 4500, y: (Math.random() - 0.5) * 4500, trips: [], offers: 0 }));
    $('counts').hidden = false;
    const riding = state.riders.map(ride);
    await Promise.all(Array.from({ length: ORDERS }, async (_, i) => {
      await sleep(600 + i * 1100 + Math.random() * 600);
      await cook(i + 1, actors.customers[i % actors.customers.length], state.kitchens[i % state.kitchens.length]);
    }));
    while ([...state.orders.values()].some((o) => o.status !== 'DELIVERED')) await sleep(300);
    state.running = false;
    await Promise.all(riding);
    $('message').textContent = `All ${ORDERS} orders delivered. Each went to exactly one rider.`;
  } catch (err) {
    state.running = false;
    $('message').textContent = err.status === 404
      ? 'The demo needs the test hooks, which are switched off on this server.'
      : `The rush stopped: ${err.message}. Start it again to retry.`;
  }
  $('start').disabled = false;
  $('start').textContent = 'Start another rush';
}

async function cook(number, customer, kitchen) {
  const angle = Math.random() * 2 * Math.PI;
  const distance = 900 + Math.random() * 1500;
  const drop = { x: kitchen.x + Math.cos(angle) * distance, y: kitchen.y + Math.sin(angle) * distance };
  const { id } = await api('POST', '/api/orders', customer.token,
    { restaurant_id: kitchen.id, items: [{ item_id: 'biryani', quantity: 1 }], drop: toPoint(drop) },
    { 'idempotency-key': crypto.randomUUID() });
  const order = { id, number, customer, kitchen, drop, status: 'PLACED' };
  state.orders.set(id, order);
  await api('POST', '/api/payments/mock/pay', customer.token, { order_id: id });
  await setStatus(order, kitchen.token, 'ACCEPTED');
  await sleep(500 + Math.random() * 1500);
  order.readyAt = Date.now();
  await setStatus(order, kitchen.token, 'READY');
  order.status = 'READY';
  if (!state.selected) selectOrder(order);
}

/** Streets run north-south and east-west, so riders turn corners instead of cutting across. */
function moveTowards(rider, goal) {
  let left = METERS_PER_TICK;
  for (const axis of ['x', 'y']) {
    const gap = goal[axis] - rider[axis];
    const step = Math.sign(gap) * Math.min(Math.abs(gap), left);
    rider[axis] += step;
    left -= Math.abs(step);
  }
  return Math.abs(goal.x - rider.x) + Math.abs(goal.y - rider.y) < 1;
}

async function ride(rider) {
  let pingAt = 0;
  let pollAt = Math.random() * 800;
  while (state.running) {
    try {
      const now = performance.now();
      if (now > pingAt) {
        pingAt = now + PING_EVERY_MS;
        await api('POST', `/api/riders/${rider.id}/location`, rider.token, toPoint(rider));
      }
      if (now > pollAt) {
        pollAt = now + 900;
        await answerOffers(rider);
      }
      const trip = rider.trips.find((t) => t.status === 'READY') ?? rider.trips[0];
      if (trip && moveTowards(rider, trip.status === 'READY' ? trip.kitchen : trip.drop)) {
        const next = trip.status === 'READY' ? 'PICKED_UP' : 'DELIVERED';
        await setStatus(trip, rider.token, next);
        trip.status = next;
        if (next === 'DELIVERED') rider.trips.splice(rider.trips.indexOf(trip), 1);
      }
    } catch (err) {
      if (err.status !== 409) console.warn(err); // a lost race or a network blip: try again next tick
    }
    await sleep(TICK_MS);
  }
}

async function answerOffers(rider) {
  const { offers } = await api('GET', `/api/riders/${rider.id}/offers`, rider.token);
  for (const offer of offers) {
    await api('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
    const order = state.orders.get(offer.order_id);
    order.rider = rider;
    rider.trips.push(order);
    state.waits.push((Date.now() - order.readyAt) / 1000);
  }
}

/* Following one order, as its customer would */

let stream;
const STATUS_TEXT = {
  PLACED: 'Order placed', ACCEPTED: 'Being prepared', READY: 'Food is ready, finding a rider',
  PICKED_UP: 'On its way', DELIVERED: 'Delivered', CANCELLED: 'Cancelled',
};
function selectOrder(order) {
  stream?.close();
  state.selected = order;
  $('order').hidden = !order;
  $('answer').textContent = '';
  if (!order) return;
  $('order-number').textContent = order.number;
  $('order-eta').textContent = 'Connecting';
  $('order-status').textContent = '';
  stream = new EventSource(`/api/orders/${order.id}/track?access_token=${order.customer.token}`);
  const show = (event) => {
    const view = JSON.parse(event.data);
    if (event.type === 'status') $('answer').textContent = ''; // the last answer is out of date now
    $('order-eta').textContent = view.status === 'DELIVERED' ? 'Arrived' : `${view.eta_minutes} min away`;
    $('order-status').textContent = view.status === 'READY' && view.rider ? 'Rider heading to the kitchen' : STATUS_TEXT[view.status];
    if (view.status === 'DELIVERED') stream.close();
  };
  for (const type of ['status', 'location', 'update']) stream.addEventListener(type, show);
}

for (const button of document.querySelectorAll('.ask button')) {
  button.addEventListener('click', async () => {
    const order = state.selected;
    $('answer').textContent = 'Checking the order';
    const reply = await api('POST', '/api/support/ask', order.customer.token, { order_id: order.id, question: button.dataset.question })
      .then((r) => r.answer, (err) => `Support could not answer: ${err.message}`);
    if (state.selected === order) $('answer').textContent = reply;
  });
}

/* The map */

const canvas = $('map');
const pen = canvas.getContext('2d');
let scale = 1;
let center = { x: 0, y: 0 };
const place = (m) => ({ x: center.x + m.x * scale, y: center.y - m.y * scale });

function resize() {
  const { width, height } = canvas.getBoundingClientRect();
  const dpr = devicePixelRatio || 1;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  pen.setTransform(dpr, 0, 0, dpr, 0, 0);
  scale = Math.min(width, height) / VIEW_METERS;
  center = { x: width / 2, y: height / 2 };
}
addEventListener('resize', resize);
resize();

function drawStreets(width, height) {
  pen.fillStyle = '#dfeadf';
  pen.fillRect(0, 0, width, height);
  pen.strokeStyle = '#f7fbf6';
  const reach = Math.ceil(Math.max(width, height) / scale / 2 / 400) + 1;
  for (let i = -reach; i <= reach; i++) {
    pen.lineWidth = i % 4 === 0 ? 9 : 3;
    const { x, y } = place({ x: i * 400, y: i * 400 });
    pen.beginPath();
    pen.moveTo(x, 0); pen.lineTo(x, height);
    pen.moveTo(0, y); pen.lineTo(width, y);
    pen.stroke();
  }
}

function drawTomato({ x, y }, size, waiting, time) {
  if (waiting) {
    pen.strokeStyle = '#eea90f';
    pen.lineWidth = 3;
    pen.beginPath();
    pen.arc(x, y, size + 4 + 2 * Math.sin(time / 180), 0, 7);
    pen.stroke();
  }
  pen.fillStyle = '#d9341f';
  pen.beginPath();
  pen.ellipse(x, y, size, size * 0.9, 0, 0, 7);
  pen.fill();
  pen.fillStyle = '#1f5c3a';
  pen.beginPath();
  for (let i = 0; i < 5; i++) {
    const a = -Math.PI / 2 + (i - 2) * 0.75;
    pen.moveTo(x, y - size * 0.55);
    pen.lineTo(x + Math.cos(a - 0.3) * size * 0.35, y - size * 0.65 + Math.sin(a - 0.3) * size * 0.3);
    pen.lineTo(x + Math.cos(a) * size * 0.75, y - size * 0.6 + Math.sin(a) * size * 0.6);
  }
  pen.fill();
}

/** Where to draw an order: at its kitchen until collected, then with its rider. */
function orderSpot(order) {
  if (order.status === 'PICKED_UP') {
    const spot = place(order.rider);
    const slot = order.rider.trips.indexOf(order);
    return { x: spot.x + 11 + slot * 13, y: spot.y - 11 };
  }
  const spot = place(order.kitchen);
  const queue = [...state.orders.values()].filter((o) => o.kitchen === order.kitchen && o.status === 'READY');
  return { x: spot.x + 18 + queue.indexOf(order) * 17, y: spot.y };
}

function draw(time) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  drawStreets(width, height);
  const live = [...state.orders.values()].filter((o) => o.status === 'READY' || o.status === 'PICKED_UP');

  for (const o of live) {
    if (!o.rider) continue;
    const from = place(o.rider);
    const to = place(o.status === 'READY' ? o.kitchen : o.drop);
    const chosen = o === state.selected;
    pen.strokeStyle = o.status === 'READY' ? '#143d2a' : '#d9341f';
    pen.globalAlpha = chosen ? 1 : 0.35;
    pen.lineWidth = chosen ? 4 : 2.5;
    pen.beginPath();
    pen.moveTo(from.x, from.y); pen.lineTo(to.x, from.y); pen.lineTo(to.x, to.y);
    pen.stroke();
    pen.globalAlpha = 1;
    if (o.status === 'PICKED_UP') {
      pen.fillStyle = '#d9341f';
      pen.beginPath(); pen.arc(to.x, to.y, chosen ? 6 : 4, 0, 7); pen.fill();
    }
  }
  for (const k of state.kitchens) {
    const { x, y } = place(k);
    pen.fillStyle = '#fff';
    pen.strokeStyle = '#143d2a';
    pen.lineWidth = 4;
    pen.beginPath(); pen.roundRect(x - 9, y - 9, 18, 18, 3); pen.fill(); pen.stroke();
  }
  for (const r of state.riders) {
    const { x, y } = place(r);
    pen.fillStyle = '#143d2a';
    pen.strokeStyle = '#fff';
    pen.lineWidth = 2.5;
    pen.beginPath(); pen.arc(x, y, r.trips.length ? 9 : 7, 0, 7); pen.fill(); pen.stroke();
  }
  for (const o of live) drawTomato(orderSpot(o), o === state.selected ? 11 : 8, o.status === 'READY' && !o.rider, time);
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

canvas.addEventListener('click', (e) => {
  const box = canvas.getBoundingClientRect();
  const near = [...state.orders.values()]
    .filter((o) => o.status === 'READY' || o.status === 'PICKED_UP')
    .map((o) => ({ o, d: Math.hypot(orderSpot(o).x - (e.clientX - box.left), orderSpot(o).y - (e.clientY - box.top)) }))
    .sort((a, b) => a.d - b.d)[0];
  if (near && near.d < 30) selectOrder(near.o);
});

setInterval(() => {
  const orders = [...state.orders.values()];
  $('waiting').textContent = orders.filter((o) => o.status === 'READY' && !o.rider).length;
  $('moving').textContent = orders.filter((o) => o.rider && o.status !== 'DELIVERED').length;
  $('delivered').textContent = orders.filter((o) => o.status === 'DELIVERED').length;
  const sorted = [...state.waits].sort((a, b) => a - b);
  if (sorted.length) $('speed').textContent = `${sorted[Math.floor(sorted.length / 2)].toFixed(1)} s`;
}, 250);

$('start').addEventListener('click', startRush);
