// =====================================================================
// MKfresh – konfigurace služeb pro účty zákazníků, košík a rezervace
// FÁZE 2 (ostré spuštění): níže doplnit skutečné hodnoty.
// Dokud jsou tu placeholdery, běží web v UKÁZKOVÉM režimu (data jen
// v prohlížeči, localStorage) a nic se neposílá na skutečný server.
// =====================================================================

// Supabase: URL projektu a veřejný "anon" klíč.
// Založení projektu: Milan přes svůj GitHub účet na supabase.com,
// schéma databáze je v souboru schema.sql v této složce.
const SUPABASE_URL = "https://ytzhodyeyvonmllcjqxd.supabase.co";
const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inl0emhvZHlleXZvbm1sbGNqcXhkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTc3MTY5MDcsImV4cCI6MjExMzI5MjkwN30.AIaHmsxvTzcVjXR396HVSVH5s9WO7dcJHWyBVYfLICo";

// Stripe Checkout: URL Supabase Edge Function, která pro objednávku
// vytvoří Stripe Checkout session a vrátí { url } k přesměrování.
// Stejný endpoint přijímá i nákup poukazu ({ voucher_purchase }) a
// objednávku hosta bez registrace ({ guest_order, booking }) a přes
// GET ?session_id=… vrací po zaplacení vydaný kód poukazu.
// Skutečné Stripe klíče (secret) žijí jen v Edge Function, nikdy tady.
const STRIPE_CHECKOUT_ENDPOINT = "https://ytzhodyeyvonmllcjqxd.supabase.co/functions/v1/stripe-checkout";

// E-mail Milanova administrátorského účtu (v databázi navíc příznak
// profiles.is_admin = true; ten rozhoduje, ne tento řádek).
const ADMIN_EMAIL = "mkfresh.brno@gmail.com";

// Hodnota parní dezinfekce zdarma podle ceníku (Kč) – používá se v profilu
// zákazníka do počítadla „Celkem jste u nás ušetřili": za každou zakázku,
// kde se pára zdarma skutečně využila (orders.steam_free_applied), se do
// úspor připočte tahle částka.
const STEAM_FREE_VALUE_CZK = 400;

// Uvítací kredit (rozhodnutí Milana 20. 12. 2026 – ZAPNUTO): úplně nový
// zákazník dostane při registraci automaticky tolik Kč jako záznam typu
// „welcome" v knize kreditů (credit_ledger). Je použitelný HNED od
// první objednávky jako běžný kredit – žádná blokace se nedělá. Platí
// pro něj stejná pravidla jako pro ostatní kredit: nejvýš 50 % ceny
// objednávky a platnost 12 měsíců. V ostrém režimu záznam zakládá
// databázový trigger při registraci (schema-4.sql, částka je tam
// uvedená natvrdo – při změně ji upravit na obou místech).
const WELCOME_CREDIT_CZK = 200;

// Nedokončená objednávka: když zákazníkovi v košíku něco zůstane a
// objednávku nedokončí, po tolika hodinách nečinnosti mu přijde jeden
// připomínkový e-mail z mkfresh.brno@gmail.com, jestli nezapomněl
// objednávku dokončit (s obsahem košíku a odkazem zpět na web).
// Připomínka se posílá jen jednou na košík; po dokončení objednávky se
// záznam košíku uzavře. Databáze: tabulka carts v schema-3.sql,
// ostrý tok odesílání je popsaný v briefu (Edge Function / plánovaná
// úloha). Samotný web e-maily neposílá.
const ABANDONED_CART_HOURS = 24;
