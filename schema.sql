-- Ticketing IT2026: pełny schemat bazy danych.
-- Tworzy wszystkie tabele, areny z miejscami oraz dwa testowe wydarzenia.
-- Uruchom na pustej bazie (np. w pgAdminie). Ponowne uruchomienie
-- niczego nie psuje ani nie dubluje: istniejące tabele i dane zostają.

BEGIN;

-- ===== Użytkownicy =====

CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    email         VARCHAR(255) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    role          VARCHAR(10)  NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    created_at    TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Linki do resetowania hasła. Przechowujemy tylko hash tokenu;
-- wiersz jest usuwany po użyciu, więc link działa jednorazowo.
CREATE TABLE IF NOT EXISTS password_resets (
    id          SERIAL PRIMARY KEY,
    user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash  CHAR(64) NOT NULL UNIQUE,
    expires_at  TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_password_resets_user_id
ON password_resets(user_id);

-- ===== Areny, miejsca i wydarzenia =====

CREATE TABLE IF NOT EXISTS arenas (
    id     SERIAL PRIMARY KEY,
    name   VARCHAR(100) NOT NULL UNIQUE,
    layout VARCHAR(10)  NOT NULL CHECK (layout IN ('theater', 'stadium'))
);

CREATE TABLE IF NOT EXISTS seats (
    id          SERIAL PRIMARY KEY,
    arena_id    INT         NOT NULL REFERENCES arenas(id),
    section     VARCHAR(20) NOT NULL,
    row_num     INT         NOT NULL,
    seat_number INT         NOT NULL,
    UNIQUE (arena_id, section, row_num, seat_number)
);

CREATE TABLE IF NOT EXISTS events (
    id          SERIAL PRIMARY KEY,
    title       VARCHAR(200)  NOT NULL,
    description TEXT,
    event_date  TIMESTAMPTZ   NOT NULL,
    price       NUMERIC(8,2)  NOT NULL CHECK (price >= 0),
    arena_id    INT           NOT NULL REFERENCES arenas(id)
);

-- Dopłata za rząd, dodawana do ceny podstawowej (nie dotyczy płyty)
CREATE TABLE IF NOT EXISTS event_row_prices (
    event_id INT          NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    row_num  INT          NOT NULL CHECK (row_num > 0),
    extra    NUMERIC(8,2) NOT NULL DEFAULT 0 CHECK (extra >= 0),
    PRIMARY KEY (event_id, row_num)
);

-- ===== Zamówienia i bilety =====

CREATE TABLE IF NOT EXISTS orders (
    id         SERIAL PRIMARY KEY,
    user_id    INT           NOT NULL REFERENCES users(id),
    total      NUMERIC(10,2) NOT NULL,
    created_at TIMESTAMPTZ   NOT NULL DEFAULT now(),
    -- Zakup traktujemy jako natychmiast opłacony (płatność symulowana)
    status     VARCHAR(20)   NOT NULL DEFAULT 'paid'
               CHECK (status IN ('pending', 'paid', 'cancelled')),
    paid_at    TIMESTAMPTZ   DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_items (
    id       SERIAL PRIMARY KEY,
    order_id INT           NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    event_id INT           NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    seat_id  INT           NOT NULL REFERENCES seats(id),
    price    NUMERIC(8,2)  NOT NULL,
    UNIQUE (event_id, seat_id)
);

-- Jeden bilet przypada na jedną pozycję zamówienia.
CREATE TABLE IF NOT EXISTS tickets (
    id              SERIAL PRIMARY KEY,
    order_item_id   INT NOT NULL UNIQUE
                    REFERENCES order_items(id) ON DELETE CASCADE,
    qr_token_hash   CHAR(64) NOT NULL UNIQUE,
    issued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    used_at         TIMESTAMPTZ,
    checked_in_by   INT REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_tickets_qr_token_hash
ON tickets(qr_token_hash);

CREATE INDEX IF NOT EXISTS idx_tickets_order_item_id
ON tickets(order_item_id);

-- Koszyk. Miejsce w koszyku jest zarezerwowane do expires_at
-- (15 minut od dodania pierwszego miejsca). UNIQUE sprawia,
-- że jedno miejsce może być naraz tylko w jednym koszyku.
CREATE TABLE IF NOT EXISTS cart_items (
    id          SERIAL PRIMARY KEY,
    user_id     INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    event_id    INT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    seat_id     INT NOT NULL REFERENCES seats(id),
    expires_at  TIMESTAMPTZ NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (event_id, seat_id)
);

CREATE INDEX IF NOT EXISTS idx_cart_items_user_id
ON cart_items(user_id);

-- ===== Dane: areny i miejsca =====

INSERT INTO arenas (name, layout) VALUES
  ('Silesian Theater Hall', 'theater'),
  ('Visual Arena', 'stadium')
ON CONFLICT (name) DO NOTHING;

-- Teatr: sektory A, B, C, po 10 rzędów po 12 miejsc
INSERT INTO seats (arena_id, section, row_num, seat_number)
SELECT a.id, s.section, r, n
FROM arenas a,
     (VALUES ('A'), ('B'), ('C')) AS s(section),
     generate_series(1, 10) AS r,
     generate_series(1, 12) AS n
WHERE a.name = 'Silesian Theater Hall'
ON CONFLICT DO NOTHING;

-- Stadion: sektory A, C, E, po 10 rzędów po 20 miejsc
INSERT INTO seats (arena_id, section, row_num, seat_number)
SELECT a.id, s.section, r, n
FROM arenas a,
     (VALUES ('A'), ('C'), ('E')) AS s(section),
     generate_series(1, 10) AS r,
     generate_series(1, 20) AS n
WHERE a.name = 'Visual Arena'
ON CONFLICT DO NOTHING;

-- Stadion: narożne sektory B i D, rząd r ma r miejsc
INSERT INTO seats (arena_id, section, row_num, seat_number)
SELECT a.id, s.section, r, n
FROM arenas a,
     (VALUES ('B'), ('D')) AS s(section),
     generate_series(1, 10) AS r,
     generate_series(1, r) AS n
WHERE a.name = 'Visual Arena'
ON CONFLICT DO NOTHING;

-- Stadion: płyta, 500 miejsc stojących
INSERT INTO seats (arena_id, section, row_num, seat_number)
SELECT id, 'FLOOR', 1, n FROM arenas, generate_series(1, 500) AS n
WHERE name = 'Visual Arena'
ON CONFLICT DO NOTHING;

-- ===== Dane: testowe wydarzenia =====

INSERT INTO events (title, description, event_date, price, arena_id)
SELECT v.title, v.description, v.event_date, v.price, a.id
FROM (VALUES
  ('Stadium test', 'blybly', TIMESTAMPTZ '2027-05-05 19:00:00+02', 120.00, 'Visual Arena'),
  ('Theater test', 'blabla', TIMESTAMPTZ '2027-06-06 20:00:00+02', 140.00, 'Silesian Theater Hall')
) AS v(title, description, event_date, price, arena)
JOIN arenas a ON a.name = v.arena
WHERE NOT EXISTS (
  SELECT 1 FROM events e WHERE e.title = v.title AND e.event_date = v.event_date
);

INSERT INTO event_row_prices (event_id, row_num, extra)
SELECT e.id, v.row_num, v.extra
FROM (VALUES
  ('Stadium test', 1, 5.00),
  ('Stadium test', 2, 10.00),
  ('Stadium test', 3, 15.00),
  ('Theater test', 1, 5.00),
  ('Theater test', 2, 10.00),
  ('Theater test', 3, 15.00),
  ('Theater test', 4, 20.00)
) AS v(title, row_num, extra)
JOIN events e ON e.title = v.title
ON CONFLICT DO NOTHING;

COMMIT;
