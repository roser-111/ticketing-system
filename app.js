// =====================================================================
// app.js: główny plik serwera (Express).
// Ustawia aplikację, definiuje wszystkie adresy (trasy) strony
// i łączy je z bazą danych (PostgreSQL) oraz widokami EJS z folderu views/.
//
// Kolejność w pliku:
//   1. Konfiguracja i middleware (sesja, dane wspólne dla widoków)
//   2. Wydarzenia (strona główna, lista, szczegóły)
//   3. Wybór miejsc i koszyk z 15-minutową rezerwacją
//   4. Płatność, zamówienia i bilety PDF
//   5. Panel administratora
//   6. Konta: rejestracja, logowanie, zmiana i reset hasła
//   7. Obsługa błędów i start serwera
// =====================================================================

const express = require("express");
const pool = require("./db"); // pula połączeń z bazą danych (plik db.js)
require("dotenv").config(); // wczytuje ustawienia z pliku .env

const crypto = require("crypto");
const {
  sendOrderTickets,
  sendPasswordReset
} = require("./services/emailService");
const {
  createTicketToken,
  hashTicketToken,
  generateOrderPDF
} = require("./services/ticketService");

// ===== 1. Konfiguracja i middleware =====

const app = express();

// Widoki (strony HTML) są w plikach .ejs w folderze views/
app.set("view engine", "ejs");

const path = require('path');
app.set('views', path.join(__dirname, 'views'));

const session = require("express-session");
const bcrypt = require("bcrypt");

// Pliki statyczne (np. public/css/site.css) są dostępne pod adresem /css/...
app.use(express.static(path.join(__dirname, "public")));
// Odczyt danych z formularzy HTML do req.body
app.use(express.urlencoded({ extended: false }));

// Formatowanie dat i cen w widokach (dostępne w każdym pliku .ejs jako fmt)
app.locals.fmt = {
  day: (d) => d.getDate(),
  month: (d) => d.toLocaleString("en-GB", { month: "short" }),
  date: (d, locale = "en-GB") =>
    d.toLocaleDateString(locale, {
      weekday: "short",
      day: "numeric",
      month: "long",
      year: "numeric",
    }),
  time: (d, locale = "en-GB") =>
    d.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }),
  price: (n) => `${Number(n).toFixed(2)} PLN`,
};

// Sesja: po zalogowaniu serwer pamięta użytkownika (ciasteczko w przeglądarce)
app.use(
  session({
    secret: "secret-secret-secret",
    resave: false,
    saveUninitialized: false,
  }),
);

// Sprawdza parametr :id w adresie (np. /events/5). Jeśli to nie liczba,
// od razu pokazuje stronę 404 zamiast pytać bazę danych.
app.param("id", (req, res, next, id) => {
  if (!/^\d{1,9}$/.test(id)) {
    return res
      .status(404)
      .render("error", { status: 404, message: "Page not found" });
  }
  next();
});

// Dane dostępne w każdym widoku: zalogowany użytkownik, bieżący adres
// (do podświetlenia menu) i jednorazowy komunikat
app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  res.locals.path = req.path;
  // Jednorazowy komunikat (np. "miejsce zostało zajęte") po przekierowaniu
  res.locals.notice = req.session.notice || null;
  delete req.session.notice;
  next();
});

// Liczba miejsc w koszyku i pozostały czas, do paska nawigacji
app.use(async (req, res, next) => {
  res.locals.cart = null;
  if (req.session.user) {
    const result = await pool.query(
      `SELECT count(*)::int AS count,
              EXTRACT(EPOCH FROM MIN(expires_at) - now())::int AS seconds_left
       FROM cart_items
       WHERE user_id = $1 AND expires_at > now()`,
      [req.session.user.id],
    );
    res.locals.cart = result.rows[0];
  }
  next();
});

// Fragment SQL: miejsce jest zajęte, gdy zostało kupione
// albo leży w czyimś koszyku, który jeszcze nie wygasł.
function seatTaken(seat, event) {
  return `(EXISTS (SELECT 1 FROM order_items oi
                  WHERE oi.seat_id = ${seat} AND oi.event_id = ${event})
        OR EXISTS (SELECT 1 FROM cart_items ci
                   WHERE ci.seat_id = ${seat} AND ci.event_id = ${event}
                     AND ci.expires_at > now()))`;
}

// ===== 2. Wydarzenia =====

// Lista wydarzeń z nazwą areny i najniższą ceną wolnego miejsca.
// Opcje: search (szukany tytuł), upcomingOnly (tylko przyszłe), limit (ile).
async function listEvents({ search = "", upcomingOnly = false, limit = null } = {}) {
  const result = await pool.query(
    `SELECT e.id, e.title, e.event_date, a.name AS arena_name,
            MIN(e.price + CASE WHEN s.section = 'FLOOR' THEN 0
                               ELSE COALESCE(erp.extra, 0) END) AS min_price
     FROM events e
     JOIN arenas a ON a.id = e.arena_id
     LEFT JOIN seats s ON s.arena_id = e.arena_id
       AND NOT ${seatTaken("s.id", "e.id")}
     LEFT JOIN event_row_prices erp ON erp.event_id = e.id AND erp.row_num = s.row_num
     WHERE e.title ILIKE $1
       ${upcomingOnly ? "AND e.event_date > now()" : ""}
     GROUP BY e.id, a.name
     ORDER BY e.event_date
     ${limit ? `LIMIT ${Number(limit)}` : ""}`,
    [`%${search}%`],
  );
  return result.rows;
}

// GET / : strona główna z trzema najbliższymi wydarzeniami
app.get("/", async (req, res) => {
  const events = await listEvents({ upcomingOnly: true, limit: 3 });
  res.render("home", { events });
});

// GET /events : lista wszystkich wydarzeń, z wyszukiwaniem po tytule (?q=)
app.get("/events", async (req, res) => {
  const q = String(req.query.q ?? "").trim();
  const events = await listEvents({ search: q });
  res.render("index", { events, q });
});

// GET /events/:id : szczegóły jednego wydarzenia i najniższa cena
app.get("/events/:id", async (req, res) => {
  const result = await pool.query(
    `SELECT e.*, a.name AS arena_name,
            MIN(e.price + CASE WHEN s.section = 'FLOOR' THEN 0
                               ELSE COALESCE(erp.extra, 0) END) AS min_price
     FROM events e
     JOIN arenas a ON a.id = e.arena_id
     LEFT JOIN seats s ON s.arena_id = e.arena_id
       AND NOT ${seatTaken("s.id", "e.id")}
     LEFT JOIN event_row_prices erp ON erp.event_id = e.id AND erp.row_num = s.row_num
     WHERE e.id = $1
     GROUP BY e.id, a.name`,
    [req.params.id],
  );
  if (result.rows.length === 0) {
    return res.status(404).send("Event not found");
  }
  res.render("event", { event: result.rows[0] });
});

// Middleware: wpuszcza tylko zalogowanych, resztę przekierowuje do logowania
function requireLogin(req, res, next) {
  if (!req.session.user) return res.redirect("/login");
  next();
}

// ===== 3. Wybór miejsc i koszyk =====

// GET /events/:id/seats : mapa sali z miejscami do wyboru.
// Dla każdego miejsca liczy cenę, czy jest zajęte i czy jest w moim koszyku,
// a potem grupuje miejsca w sektory i rzędy dla widoku seats.ejs.
app.get("/events/:id/seats", requireLogin, async (req, res) => {
  const eventResult = await pool.query(
    `SELECT e.*, a.name AS arena_name, a.layout
     FROM events e JOIN arenas a ON a.id = e.arena_id
     WHERE e.id = $1`,
    [req.params.id],
  );
  if (eventResult.rows.length === 0) {
    return res.status(404).send("Event not found");
  }
  const event = eventResult.rows[0];

  const seatsResult = await pool.query(
    `SELECT s.id, s.section, s.row_num, s.seat_number,
            ${seatTaken("s.id", "e.id")} AS taken,
            EXISTS (SELECT 1 FROM cart_items mine
                    WHERE mine.seat_id = s.id AND mine.event_id = e.id
                      AND mine.user_id = $2 AND mine.expires_at > now()) AS in_cart,
            e.price + COALESCE(erp.extra, 0) AS price
     FROM seats s
     JOIN events e ON e.id = $1
     LEFT JOIN event_row_prices erp ON erp.event_id = e.id AND erp.row_num = s.row_num
     WHERE s.arena_id = e.arena_id
     ORDER BY s.section, s.row_num, s.seat_number`,
    [req.params.id, req.session.user.id],
  );

  const sections = {};
  let floorFree = 0;
  let floorInCart = 0;
  seatsResult.rows.forEach((seat) => {
    if (seat.section === "FLOOR") {
      if (!seat.taken) floorFree++;
      if (seat.in_cart) floorInCart++;
      return;
    }
    sections[seat.section] ??= {};
    (sections[seat.section][seat.row_num] ??= []).push(seat);
  });

  // Jeden kolor na każdą cenę, od najtańszej (legenda nad mapą)
  const palette = ["#66bb6a", "#64b5f6", "#ffd54f", "#ba68c8", "#4dd0e1",
                   "#f06292", "#ffa726", "#d63330", "#f36532", "#d4e157"];
  const prices = [...new Set(
    seatsResult.rows.filter((s) => s.section !== "FLOOR").map((s) => s.price),
  )].sort((a, b) => a - b);
  const priceColors = {};
  prices.forEach((p, i) => (priceColors[p] = palette[i % palette.length]));

  res.render("seats", {
    event,
    sections,
    floorFree,
    floorInCart,
    priceColors,
    cartMinutes: CART_MINUTES,
  });
});

// Numery miejsc z formularza: tylko poprawne liczby, bez powtórzeń
function toSeatIds(body) {
  if (!body.seats) return [];
  const ids = [].concat(body.seats).map(Number);
  return [...new Set(ids.filter((id) => Number.isSafeInteger(id) && id > 0))];
}

// Liczba biletów na płytę z formularza (0, gdy pole puste lub błędne)
function toFloorCount(body) {
  const n = Number(body.floor);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

// Ceny wybranych miejsc dla danego wydarzenia: cena bazowa + dopłata za rząd.
// Zwraca tylko miejsca z areny tego wydarzenia (inne są pomijane).
function getSeatPrices(db, eventId, seatIds) {
  return db.query(
    `SELECT s.id, s.section, s.row_num, s.seat_number,
            e.price + COALESCE(erp.extra, 0) AS price
     FROM seats s
     JOIN events e ON e.id = $1 AND e.arena_id = s.arena_id
     LEFT JOIN event_row_prices erp
       ON erp.event_id = e.id AND erp.row_num = s.row_num AND s.section <> 'FLOOR'
     WHERE s.id = ANY($2)
     ORDER BY s.section, s.row_num, s.seat_number`,
    [eventId, seatIds],
  );
}

// Miejsca w koszyku są zarezerwowane przez CART_MINUTES od dodania
// pierwszego miejsca. Dodanie kolejnych miejsc nie przedłuża czasu.
// Domyślnie 15 minut; CART_MINUTES w .env pozwala to zmienić (np. do testów).
const CART_MINUTES = Number(process.env.CART_MINUTES) || 15;

// POST /events/:id/cart : dodanie miejsc (i/lub biletów na płytę) do koszyka.
// Wszystko dzieje się w jednej transakcji: albo dodamy wszystkie miejsca,
// albo żadnego (np. gdy ktoś inny właśnie je zajął).
app.post("/events/:id/cart", requireLogin, async (req, res) => {
  const eventId = Number(req.params.id);
  const userId = req.session.user.id;
  const seatIds = toSeatIds(req.body);
  const floor = toFloorCount(req.body);

  const backToSeats = (message) => {
    req.session.notice = message;
    return res.redirect(`/events/${eventId}/seats`);
  };

  if (seatIds.length === 0 && floor === 0) {
    return res.redirect(`/events/${eventId}/seats`);
  }

  const eventResult = await pool.query(
    "SELECT id, arena_id FROM events WHERE id = $1",
    [eventId],
  );
  if (eventResult.rows.length === 0) {
    return res.status(404).send("Event not found");
  }
  const event = eventResult.rows[0];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Wygasłe miejsca z własnego koszyka zwalniamy od razu
    await client.query(
      "DELETE FROM cart_items WHERE user_id = $1 AND expires_at <= now()",
      [userId],
    );

    // Bilety na płytę: wybieramy dowolne wolne miejsca stojące.
    // SKIP LOCKED: dwie osoby naraz nie dostaną tych samych miejsc.
    if (floor > 0) {
      const free = await client.query(
        `SELECT s.id FROM seats s
         WHERE s.arena_id = $1
           AND s.section = 'FLOOR'
           AND NOT ${seatTaken("s.id", "$2")}
         ORDER BY s.id
         LIMIT $3
         FOR UPDATE SKIP LOCKED`,
        [event.arena_id, eventId, floor],
      );

      if (free.rows.length < floor) {
        await client.query("ROLLBACK");
        return backToSeats("Sorry, not enough floor tickets left.");
      }

      free.rows.forEach((r) => seatIds.push(r.id));
    }

    // Miejsca muszą należeć do areny tego wydarzenia i być wolne
    const seats = await getSeatPrices(client, eventId, seatIds);
    const taken = await client.query(
      `SELECT 1 FROM seats s
       WHERE s.id = ANY($1) AND ${seatTaken("s.id", "$2")}`,
      [seatIds, eventId],
    );

    if (seats.rows.length !== seatIds.length || taken.rowCount > 0) {
      await client.query("ROLLBACK");
      return backToSeats(
        "Some of the selected seats were just taken. Please choose again.",
      );
    }

    // Wygasłe rezerwacje innych osób na tych miejscach usuwamy,
    // żeby nie blokowały wstawienia (UNIQUE na event_id, seat_id)
    await client.query(
      `DELETE FROM cart_items
       WHERE event_id = $1 AND seat_id = ANY($2) AND expires_at <= now()`,
      [eventId, seatIds],
    );

    // Czas koszyka liczy się od pierwszego miejsca
    const expires = await client.query(
      `SELECT COALESCE(MIN(expires_at), now() + make_interval(secs => $2))
                AS expires_at
       FROM cart_items
       WHERE user_id = $1`,
      [userId, CART_MINUTES * 60],
    );

    await client.query(
      `INSERT INTO cart_items (user_id, event_id, seat_id, expires_at)
       SELECT $1, $2, unnest($3::int[]), $4`,
      [userId, eventId, seatIds, expires.rows[0].expires_at],
    );

    await client.query("COMMIT");
    // Zapamiętujemy termin koszyka w sesji, żeby po wygaśnięciu pokazać
    // komunikat, nawet jeśli ktoś inny zdążył już zająć te miejsca
    req.session.cartExpiresAt = expires.rows[0].expires_at.toISOString();
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23505") {
      return backToSeats(
        "Some of the selected seats were just taken. Please choose again.",
      );
    }
    throw err;
  } finally {
    client.release();
  }

  res.redirect("/cart");
});

// Aktywne (niewygasłe) pozycje koszyka użytkownika z aktualnymi cenami.
// lock = true blokuje te wiersze do końca transakcji (używane przy płatności).
async function getCartItems(db, userId, lock = false) {
  const result = await db.query(
    `SELECT ci.id, ci.event_id, ci.seat_id,
            e.title, e.event_date,
            s.section, s.row_num, s.seat_number,
            e.price + COALESCE(erp.extra, 0) AS price,
            EXTRACT(EPOCH FROM ci.expires_at - now())::int AS seconds_left
     FROM cart_items ci
     JOIN events e ON e.id = ci.event_id
     JOIN seats s ON s.id = ci.seat_id
     LEFT JOIN event_row_prices erp
       ON erp.event_id = e.id AND erp.row_num = s.row_num AND s.section <> 'FLOOR'
     WHERE ci.user_id = $1 AND ci.expires_at > now()
     ORDER BY e.event_date, e.id, s.section, s.row_num, s.seat_number
     ${lock ? "FOR UPDATE OF ci" : ""}`,
    [userId],
  );
  return result.rows;
}

// GET /cart : strona koszyka. Usuwa wygasłe pozycje, grupuje resztę
// według wydarzeń i przekazuje do widoku pozostały czas rezerwacji.
app.get("/cart", requireLogin, async (req, res) => {
  const userId = req.session.user.id;

  const expired = await pool.query(
    "DELETE FROM cart_items WHERE user_id = $1 AND expires_at <= now()",
    [userId],
  );
  const items = await getCartItems(pool, userId);

  // Grupujemy pozycje według wydarzenia
  const events = [];
  for (const item of items) {
    let ev = events[events.length - 1];
    if (!ev || ev.id !== item.event_id) {
      ev = {
        id: item.event_id,
        title: item.title,
        event_date: item.event_date,
        seats: [],
        floor: [],
        subtotal: 0,
      };
      events.push(ev);
    }
    (item.section === "FLOOR" ? ev.floor : ev.seats).push(item);
    ev.subtotal += Number(item.price);
  }

  const total = items.reduce((sum, i) => sum + Number(i.price), 0);

  const deadline = req.session.cartExpiresAt;
  const expiredBySession =
    items.length === 0 && deadline && new Date(deadline) <= new Date();
  if (items.length === 0) delete req.session.cartExpiresAt;

  const notice =
    res.locals.notice ||
    (expired.rowCount > 0 || expiredBySession
      ? "Your cart expired and the seats were released."
      : null);

  res.render("cart", {
    events,
    total: total.toFixed(2),
    secondsLeft: items.length ? Math.min(...items.map((i) => i.seconds_left)) : 0,
    notice,
  });
});

// POST /cart/remove : usunięcie wybranych pozycji (czas koszyka się nie zmienia)
app.post("/cart/remove", requireLogin, async (req, res) => {
  const ids = [].concat(req.body.items ?? []).map(Number).filter(Number.isSafeInteger);
  await pool.query(
    "DELETE FROM cart_items WHERE id = ANY($1) AND user_id = $2",
    [ids, req.session.user.id],
  );
  res.redirect("/cart");
});

// POST /cart/clear : opróżnienie całego koszyka
app.post("/cart/clear", requireLogin, async (req, res) => {
  await pool.query("DELETE FROM cart_items WHERE user_id = $1", [
    req.session.user.id,
  ]);
  delete req.session.cartExpiresAt;
  res.redirect("/cart");
});

// ===== 4. Płatność, zamówienia i bilety =====

// Zapisuje zamówienie jednego wydarzenia razem z biletami.
// Każdy bilet dostaje podpisany token do kodu QR; w bazie trzymamy tylko jego hash.
async function createOrder(client, userId, eventId, items) {
  const total = items
    .reduce((sum, item) => sum + Number(item.price), 0)
    .toFixed(2);

  const order = await client.query(
    `INSERT INTO orders (user_id, total)
     VALUES ($1, $2)
     RETURNING id`,
    [userId, total],
  );
  const orderId = order.rows[0].id;

  for (const item of items) {
    const orderItem = await client.query(
      `INSERT INTO order_items
       (order_id, event_id, seat_id, price)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [orderId, eventId, item.seat_id, item.price],
    );

    const ticketSequence = await client.query(
      `SELECT nextval(pg_get_serial_sequence('tickets', 'id')) AS id`,
    );
    const ticketId = ticketSequence.rows[0].id;
    const tokenHash = hashTicketToken(createTicketToken(ticketId));

    await client.query(
      `INSERT INTO tickets
       (id, order_item_id, qr_token_hash)
       VALUES ($1, $2, $3)`,
      [ticketId, orderItem.rows[0].id, tokenHash],
    );
  }

  return orderId;
}

// Generuje PDF z biletami zamówienia i wysyła go kupującemu
async function emailOrderTickets(orderId, userId) {
  const userResult = await pool.query(
    "SELECT email FROM users WHERE id = $1",
    [userId],
  );

  const ticketsResult = await pool.query(
    `SELECT
       t.id AS ticket_id,
       e.title AS event_title,
       e.event_date,
       a.name AS arena_name,
       s.section,
       s.row_num,
       s.seat_number,
       oi.price
     FROM orders o
     JOIN order_items oi ON oi.order_id = o.id
     JOIN tickets t ON t.order_item_id = oi.id
     JOIN events e ON e.id = oi.event_id
     JOIN arenas a ON a.id = e.arena_id
     JOIN seats s ON s.id = oi.seat_id
     WHERE o.id = $1
       AND o.user_id = $2
       AND o.status = 'paid'
     ORDER BY s.section, s.row_num, s.seat_number`,
    [orderId, userId],
  );

  if (userResult.rows.length === 0 || !userResult.rows[0].email) {
    throw new Error("Nie znaleziono adresu e-mail użytkownika.");
  }

  if (ticketsResult.rows.length === 0) {
    throw new Error("Nie znaleziono biletów do wysłania.");
  }

  const pdfBuffer = await generateOrderPDF(ticketsResult.rows);
  await sendOrderTickets(userResult.rows[0].email, orderId, pdfBuffer);

  console.log(`Bilety z zamówienia #${orderId} wysłane e-mailem.`);
}

// POST /cart/pay : płatność (symulowana). Cały koszyk zamienia się
// w zamówienia, po jednym na każde wydarzenie, a potem wysyłamy bilety e-mailem.
app.post("/cart/pay", requireLogin, async (req, res) => {
  const userId = req.session.user.id;
  const orderIds = [];
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    // Blokujemy pozycje, żeby nie wygasły ani nie zniknęły w trakcie
    const items = await getCartItems(client, userId, true);

    if (items.length === 0) {
      await client.query("ROLLBACK");
      req.session.notice =
        "Your cart is empty or has expired, so nothing was charged.";
      return res.redirect("/cart");
    }

    const byEvent = new Map();
    for (const item of items) {
      if (!byEvent.has(item.event_id)) byEvent.set(item.event_id, []);
      byEvent.get(item.event_id).push(item);
    }

    for (const [eventId, eventItems] of byEvent) {
      orderIds.push(await createOrder(client, userId, eventId, eventItems));
    }

    await client.query("DELETE FROM cart_items WHERE user_id = $1", [userId]);
    await client.query("COMMIT");
    delete req.session.cartExpiresAt;
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23505") {
      req.session.notice =
        "One of the seats in your cart was already sold. Nothing was charged.";
      return res.redirect("/cart");
    }
    throw err;
  } finally {
    client.release();
  }

  // E-maile wysyłamy po zapisaniu zamówień, w tle.
  // Błąd wysyłki nie anuluje zamówienia.
  for (const orderId of orderIds) {
    emailOrderTickets(orderId, userId).catch((emailError) =>
      console.error(
        `Zamówienie #${orderId} zapisane, ale e-mail nie został wysłany:`,
        emailError,
      ),
    );
  }

  res.redirect("/orders");
});

// GET /orders : zamówienia zalogowanego użytkownika (strona "Moje zamówienia").
// Zamówienie można anulować najpóźniej 7 dni przed wydarzeniem.
app.get("/orders", requireLogin, async (req, res) => {
  const result = await pool.query(
    `SELECT
       o.id AS order_id,
       o.total,
       o.created_at,
       e.title,
       e.event_date,
       s.section,
       s.row_num,
       s.seat_number
     FROM orders o
     JOIN order_items oi ON oi.order_id = o.id
     JOIN events e ON e.id = oi.event_id
     JOIN seats s ON s.id = oi.seat_id
     WHERE o.user_id = $1
     ORDER BY o.created_at DESC,
              s.section,
              s.row_num,
              s.seat_number`,
    [req.session.user.id]
  );

  const orders = {};

  result.rows.forEach((row) => {
    orders[row.order_id] ??= {
      id: row.order_id,
      total: row.total,
      created_at: row.created_at,
      title: row.title,
      event_date: row.event_date,
      can_cancel:
        row.event_date.getTime() - Date.now() >
        7 * 24 * 60 * 60 * 1000,
      seats: []
    };

    orders[row.order_id].seats.push(row);
  });

  res.render("orders", {
    orders: Object.values(orders).reverse()
  });
});


// GET /orders/:id/pdf : pobranie jednego PDF ze wszystkimi biletami zamówienia
// (tylko własnego zamówienia: warunek o.user_id = zalogowany użytkownik)
app.get(
  "/orders/:id/pdf",
  requireLogin,
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT
           t.id AS ticket_id,
           e.title AS event_title,
           e.event_date,
           a.name AS arena_name,
           s.section,
           s.row_num,
           s.seat_number,
           oi.price
         FROM orders o
         JOIN order_items oi ON oi.order_id = o.id
         JOIN tickets t ON t.order_item_id = oi.id
         JOIN events e ON e.id = oi.event_id
         JOIN arenas a ON a.id = e.arena_id
         JOIN seats s ON s.id = oi.seat_id
         WHERE o.id = $1
           AND o.user_id = $2
           AND o.status = 'paid'
         ORDER BY s.section, s.row_num, s.seat_number`,
        [req.params.id, req.session.user.id]
      );

      if (result.rows.length === 0) {
        return res.status(404).send(
          "Order or tickets not found."
        );
      }

      const pdf = await generateOrderPDF(result.rows);

      res.setHeader(
        "Content-Type",
        "application/pdf"
      );

      res.setHeader(
        "Content-Disposition",
        `attachment; filename="bilety-zamowienie-${req.params.id}.pdf"`
      );

      res.setHeader(
        "Content-Length",
        pdf.length
      );

      res.send(pdf);

    } catch (err) {
      console.error("PDF generation error:", err);

      res.status(500).send(
        "Could not generate ticket PDF."
      );
    }
  }
);


// POST /orders/:id/cancel : anulowanie własnego zamówienia,
// tylko gdy do wydarzenia zostało więcej niż 7 dni
app.post(
  "/orders/:id/cancel",
  requireLogin,
  async (req, res) => {
    const result = await pool.query(
      `DELETE FROM orders o
       WHERE o.id = $1
         AND o.user_id = $2
         AND EXISTS (
           SELECT 1
           FROM order_items oi
           JOIN events e ON e.id = oi.event_id
           WHERE oi.order_id = o.id
             AND e.event_date > now() + interval '7 days'
         )
       RETURNING o.id`,
      [req.params.id, req.session.user.id]
    );

    if (result.rowCount === 0) {
      return res.status(400).render("error", {
        status: 400,
        message: "This order can't be cancelled"
      });
    }

    res.redirect("/orders");
  }
);


// ===== 5. Panel administratora =====

// Middleware: wpuszcza tylko administratorów (role = 'admin')
function requireAdmin(req, res, next) {
  if (!req.session.user) return res.redirect("/login");
  if (req.session.user.role !== "admin")
    return res.status(403).send("Admins only");
  next();
}

// Największy numer rzędu (bez płyty): tyle pól "dopłata za rząd" ma formularz
async function getRowCount() {
  const result = await pool.query(
    "SELECT MAX(row_num) AS max FROM seats WHERE section <> 'FLOOR'",
  );
  return result.rows[0].max || 0;
}

// Zapisuje dopłaty za rzędy z formularza (pola extra_1, extra_2, ...).
// Najpierw usuwa stare, potem zapisuje tylko dopłaty większe od zera.
async function saveRowPrices(eventId, body) {
  const rowCount = await getRowCount();
  await pool.query("DELETE FROM event_row_prices WHERE event_id = $1", [eventId]);
  for (let r = 1; r <= rowCount; r++) {
    const extra = Number(body["extra_" + r]);
    if (extra > 0) {
      await pool.query(
        "INSERT INTO event_row_prices (event_id, row_num, extra) VALUES ($1, $2, $3)",
        [eventId, r, extra],
      );
    }
  }
}

// GET /admin/events/new : pusty formularz nowego wydarzenia
app.get("/admin/events/new", requireAdmin, async (req, res) => {
  const arenas = await pool.query("SELECT id, name FROM arenas ORDER BY name");
  const rowCount = await getRowCount();
  res.render("event_form", {
    event: null, dateValue: "", arenas: arenas.rows, rowCount, extras: {},
  });
});

// POST /admin/events : zapisanie nowego wydarzenia i dopłat za rzędy
app.post("/admin/events", requireAdmin, async (req, res) => {
  const { title, description, event_date, price, arena_id } = req.body;
  const result = await pool.query(
    "INSERT INTO events (title, description, event_date, price, arena_id) VALUES ($1, $2, $3, $4, $5) RETURNING id",
    [title, description, event_date, price, arena_id],
  );
  await saveRowPrices(result.rows[0].id, req.body);
  res.redirect("/events");
});

// GET /admin/events/:id/edit : formularz edycji z aktualnymi danymi wydarzenia
app.get("/admin/events/:id/edit", requireAdmin, async (req, res) => {
  const result = await pool.query("SELECT * FROM events WHERE id = $1", [
    req.params.id,
  ]);
  if (result.rows.length === 0) return res.status(404).send("Event not found");
  const event = result.rows[0];
  const arenas = await pool.query("SELECT id, name FROM arenas ORDER BY name");
  // Data w formacie, którego wymaga pole <input type="datetime-local">
  const d = event.event_date;
  const dateValue = new Date(d.getTime() - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
    const extrasResult = await pool.query(
    "SELECT row_num, extra FROM event_row_prices WHERE event_id = $1",
    [req.params.id],
  );
  const extras = {};
  extrasResult.rows.forEach((r) => (extras[r.row_num] = r.extra));
  const rowCount = await getRowCount();
  res.render("event_form", { event, dateValue, arenas: arenas.rows, rowCount, extras });
});

// POST /admin/events/:id/edit : zapisanie zmian w wydarzeniu
app.post("/admin/events/:id/edit", requireAdmin, async (req, res) => {
  const { title, description, event_date, price, arena_id } = req.body;
  await pool.query(
    "UPDATE events SET title = $1, description = $2, event_date = $3, price = $4, arena_id = $5 WHERE id = $6",
    [title, description, event_date, price, arena_id, req.params.id],
  );
  await saveRowPrices(req.params.id, req.body);
  res.redirect("/events");
});

// POST /admin/events/:id/delete : usunięcie wydarzenia
// (baza usuwa też jego bilety, pozycje zamówień i koszyków: ON DELETE CASCADE)
app.post("/admin/events/:id/delete", requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM events WHERE id = $1", [req.params.id]);
  res.redirect("/events");
});

// GET /admin/orders : wszystkie zamówienia wszystkich użytkowników
// (string_agg skleja listę miejsc zamówienia w jeden tekst)
app.get("/admin/orders", requireAdmin, async (req, res) => {
  const result = await pool.query(
    `SELECT o.id, o.total, o.created_at, u.email, e.title,
            string_agg(CASE WHEN s.section = 'FLOOR' THEN 'Floor'
                ELSE 'Sec ' || s.section || ', row ' || s.row_num || ', seat ' || s.seat_number END,
           '; ' ORDER BY s.section, s.row_num, s.seat_number) AS seats
     FROM orders o
     JOIN users u ON u.id = o.user_id
     JOIN order_items oi ON oi.order_id = o.id
     JOIN events e ON e.id = oi.event_id
     JOIN seats s ON s.id = oi.seat_id
     GROUP BY o.id, u.email, e.title
     ORDER BY o.created_at DESC`,
  );
  res.render("admin_orders", { orders: result.rows });
});

// POST /admin/orders/:id/cancel : anulowanie dowolnego zamówienia przez admina
// (bez limitu 7 dni; miejsca znowu stają się wolne)
app.post("/admin/orders/:id/cancel", requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM orders WHERE id = $1", [req.params.id]);
  res.redirect("/admin/orders");
});

// ===== 6. Konta użytkowników =====

// Wspólne zasady dla nowego hasła (rejestracja, zmiana, reset).
// Zwraca komunikat błędu albo null, gdy hasło jest poprawne.
function newPasswordError(password, confirm = password) {
  if (typeof password !== "string" || password.length < 6) {
    return "Password must be at least 6 characters";
  }
  if (password !== confirm) {
    return "Passwords don't match";
  }
  return null;
}

// GET /register : formularz zakładania konta
app.get("/register", (req, res) => res.render("register", { error: null }));

// POST /register : tworzy konto. Hasło zapisujemy jako hash bcrypt,
// nigdy jako zwykły tekst. Kod 23505 = taki e-mail już istnieje.
app.post("/register", async (req, res) => {
  const { email, password } = req.body;
  const passwordError = newPasswordError(password);
  if (typeof email !== "string" || passwordError) {
    return res
      .status(400)
      .render("register", { error: passwordError || "Please enter your email" });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    await pool.query(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2)",
      [email, hash],
    );
    res.redirect("/login");
  } catch (err) {
    if (err.code === "23505") {
      return res.render("register", { error: "Email already registered" });
    }
    throw err;
  }
});

// GET /login : formularz logowania
app.get("/login", (req, res) => res.render("login", { error: null }));

// POST /login : sprawdza e-mail i hasło (bcrypt.compare porównuje z hashem)
// i zapisuje użytkownika w sesji
app.post("/login", async (req, res) => {
  const { email, password } = req.body;
  const result = await pool.query("SELECT * FROM users WHERE email = $1", [
    email,
  ]);
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return res.render("login", { error: "Wrong email or password" });
  }
  req.session.user = { id: user.id, email: user.email, role: user.role };
  res.redirect("/events");
});

// GET /logout : usuwa sesję (wylogowanie)
app.get("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/"));
});

// GET /account/password : formularz zmiany hasła zalogowanego użytkownika
app.get("/account/password", requireLogin, (req, res) => {
  res.render("change_password", { error: null, success: false });
});

// POST /account/password : zmiana hasła. Wymaga podania obecnego hasła,
// a nowe musi spełniać zasady i różnić się od starego.
app.post("/account/password", requireLogin, async (req, res) => {
  const { current_password, new_password, confirm_password } = req.body;
  const fail = (error) =>
    res.status(400).render("change_password", { error, success: false });

  if (typeof current_password !== "string" || typeof new_password !== "string") {
    return fail("Please fill in all fields");
  }
  const passwordError = newPasswordError(new_password, confirm_password);
  if (passwordError) {
    return fail(passwordError);
  }

  const result = await pool.query(
    "SELECT password_hash FROM users WHERE id = $1",
    [req.session.user.id],
  );
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(current_password, user.password_hash))) {
    return fail("Current password is incorrect");
  }
  if (await bcrypt.compare(new_password, user.password_hash)) {
    return fail("New password must be different from the current one");
  }

  const hash = await bcrypt.hash(new_password, 10);
  await pool.query("UPDATE users SET password_hash = $1 WHERE id = $2", [
    hash,
    req.session.user.id,
  ]);
  res.render("change_password", { error: null, success: true });
});

// ----- Reset hasła przez e-mail -----
// Jak to działa: użytkownik podaje e-mail, dostaje link z losowym tokenem
// ważny 60 minut, a po kliknięciu ustawia nowe hasło. Link działa jeden raz.
//
// Adres strony do linku w e-mailu. Nie bierzemy go z nagłówka Host,
// bo ktoś mógłby podmienić domenę w linku i przechwycić token.
const APP_URL = (process.env.APP_URL || "http://localhost:3000").replace(/\/+$/, "");
const RESET_VALID_MINUTES = 60;
const RESET_COOLDOWN_SECONDS = 120;

// Hash SHA-256 tokenu. W bazie trzymamy tylko hash, więc wyciek bazy
// nie daje działających linków do resetu.
function hashResetToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Zwraca user_id dla ważnego tokenu albo null
async function findValidReset(token) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
  const result = await pool.query(
    "SELECT user_id FROM password_resets WHERE token_hash = $1 AND expires_at > now()",
    [hashResetToken(token)],
  );
  return result.rows[0] ? result.rows[0].user_id : null;
}

// Tworzy nowy token i wysyła e-mail z linkiem do resetu.
// Dla nieistniejącego adresu nic nie robi (i nikomu tego nie zdradza).
async function sendResetLink(email) {
  const userResult = await pool.query(
    "SELECT id, email FROM users WHERE email = $1",
    [email],
  );
  const user = userResult.rows[0];
  if (!user) return;

  // Najwyżej jeden e-mail na konto co RESET_COOLDOWN_SECONDS
  const recent = await pool.query(
    `SELECT 1 FROM password_resets
     WHERE user_id = $1 AND created_at > now() - make_interval(secs => $2)`,
    [user.id, RESET_COOLDOWN_SECONDS],
  );
  if (recent.rowCount > 0) return;

  const token = crypto.randomBytes(32).toString("hex");
  // Nowy link unieważnia poprzednie
  await pool.query("DELETE FROM password_resets WHERE user_id = $1", [user.id]);
  await pool.query(
    `INSERT INTO password_resets (user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + make_interval(mins => $3))`,
    [user.id, hashResetToken(token), RESET_VALID_MINUTES],
  );

  await sendPasswordReset(
    user.email,
    `${APP_URL}/reset-password?token=${token}`,
    RESET_VALID_MINUTES,
  );
}

// GET /forgot-password : formularz "Nie pamiętam hasła"
app.get("/forgot-password", (req, res) => {
  res.render("forgot_password", { sent: false, error: null });
});

// POST /forgot-password : przyjmuje e-mail i wysyła link w tle
app.post("/forgot-password", (req, res) => {
  const email = typeof req.body.email === "string" ? req.body.email.trim() : "";
  if (!email) {
    return res
      .status(400)
      .render("forgot_password", { sent: false, error: "Please enter your email" });
  }

  // Ta sama odpowiedź od razu, czy konto istnieje, czy nie,
  // żeby nie dało się sprawdzić, które adresy są zarejestrowane.
  res.render("forgot_password", { sent: true, error: null });

  sendResetLink(email).catch((err) =>
    console.error("Password reset email error:", err),
  );
});

// GET /reset-password?token=... : strona z linku w e-mailu.
// Pokazuje formularz nowego hasła albo informację, że link wygasł.
app.get("/reset-password", async (req, res) => {
  const token = req.query.token;
  const userId = await findValidReset(token);
  res.status(userId ? 200 : 400).render("reset_password", {
    token: userId ? token : null,
    error: null,
    done: false,
  });
});

// POST /reset-password : ustawia nowe hasło i zużywa token (w jednej transakcji)
app.post("/reset-password", async (req, res) => {
  const { token, new_password, confirm_password } = req.body;
  const invalidLink = () =>
    res.status(400).render("reset_password", { token: null, error: null, done: false });

  if (!(await findValidReset(token))) return invalidLink();

  const passwordError = newPasswordError(new_password, confirm_password);
  if (passwordError) {
    return res
      .status(400)
      .render("reset_password", { token, error: passwordError, done: false });
  }

  const hash = await bcrypt.hash(new_password, 10);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Usunięcie wiersza zużywa token, więc link działa tylko raz
    const used = await client.query(
      `DELETE FROM password_resets
       WHERE token_hash = $1 AND expires_at > now()
       RETURNING user_id`,
      [hashResetToken(token)],
    );
    if (used.rowCount === 0) {
      await client.query("ROLLBACK");
      return invalidLink();
    }
    const userId = used.rows[0].user_id;
    await client.query("UPDATE users SET password_hash = $1 WHERE id = $2", [
      hash,
      userId,
    ]);
    await client.query("DELETE FROM password_resets WHERE user_id = $1", [userId]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  res.render("reset_password", { token: null, error: null, done: true });
});

// ===== 7. Obsługa błędów i start serwera =====

// Każdy nieobsłużony błąd: zapis w konsoli i strona "500" dla użytkownika
app.use((err, req, res, next) => {
  console.error(err);
  res
    .status(500)
    .render("error", { status: 500, message: "Something went wrong" });
});

// Uruchomienie serwera na porcie 3000
app.listen(3000, () => console.log("http://localhost:3000"));
