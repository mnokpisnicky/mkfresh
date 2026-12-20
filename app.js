// =====================================================================
// MKfresh – účty zákazníků, profil, košík, rezervace a administrace
// Napojení: Supabase Auth + databáze (viz schema.sql), Stripe Checkout.
// Dokud nejsou v config.js skutečné hodnoty, běží UKÁZKOVÝ režim
// (localStorage) – jde si všechno proklikat bez serveru.
// =====================================================================
(function () {
  "use strict";

  var DEMO = (typeof SUPABASE_URL === "undefined") || !SUPABASE_URL || SUPABASE_URL.indexOf("DOPLNIT") !== -1 || (typeof SUPABASE_ANON_KEY === "undefined") || !SUPABASE_ANON_KEY || SUPABASE_ANON_KEY.indexOf("DOPLNIT") !== -1;
  var sb = null;
  if (!DEMO && window.supabase) {
    sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  }

  // Hlavičky pro volání platební funkce (Supabase Edge Functions):
  // brána vyžaduje Authorization: Bearer <anon klíč> a hlavičku
  // apikey, jinak volání odmítne (UNAUTHORIZED_NO_AUTH_HEADER)
  // a web ukáže „Platební brána nevrátila adresu“.
  function stripeFnHeaders() {
    var h = { "Content-Type": "application/json" };
    if (typeof SUPABASE_ANON_KEY !== "undefined" && SUPABASE_ANON_KEY) {
      h["Authorization"] = "Bearer " + SUPABASE_ANON_KEY;
      h["apikey"] = SUPABASE_ANON_KEY;
    }
    return h;
  }
  window.mkfStripeFnHeaders = stripeFnHeaders;

  // ---------- Pravidla kreditu (jediné místo, odkud se berou) ----------
  var CREDIT_RULES = {
    REWARD_CZK: 200,              // odměna za doporučení + recenzi (oběma)
    MAX_SHARE: 0.5,               // na jednu objednávku max 50 % její ceny
    // Kredit jde uplatnit JEN na služby čištěné tepovačem (Milan
    // 20. 12. 2026). Způsobilost se odvozuje z kategorie položky –
    // kategorie jsou panely kalkulačky (data-cpanel v index.html):
    //   způsobilé:  sedacky (Sedačky & čalounění vč. kusových koberců
    //               a impregnace), matrace (Matrace), auto (Děti –
    //               dětské autosedačky a kočárky)
    //   nezpůsobilé: para (Pára), koupelna (Koupelna), servis
    //               (Čištění spotřebičů & hodinový manžel)
    ELIGIBLE_CATS: ["sedacky", "matrace", "auto"],
    // Výjimky na úrovni konkrétních položek uvnitř jinak způsobilé
    // kategorie (Milan 20. 12. 2026): plošný koberec a kožená sedačka
    // se tepovačem nečistí v rámci kreditu – kredit na ně neplatí,
    // i když patří do panelu Sedačky & čalounění. Názvy = data-name
    // řádků kalkulačky v index.html (podle nich se položky poznávají
    // i všude jinde v košíku).
    INELIGIBLE_ITEMS: ["Plošný koberec celoplošný (m²)", "Kožená sedačka — čištění a výživa kůže"],
    // Práh i podlaha se vztahují na samotnou část čištění tepovačem
    // (způsobilý mezisoučet), NE na celou zakázku (Milanova korekce
    // 20. 12. 2026): kredit jde uplatnit, jen když je čištění
    // tepovačem v objednávce nad 1 000 Kč – způsobilé položky
    // za 1 000 Kč a méně znamenají kredit 0 bez ohledu na celkovou
    // cenu zakázky. A kredit smí cenu samotného čištění tepovačem
    // snížit nejníž na 1 000 Kč (kredit je proto shora omezený
    // i rozdílem způsobilé položky − 1 000 Kč). Příklad Milana:
    // sedačka 1 600 + sušička 3 000 → kredit jen 600 (za sedačku
    // zákazník zaplatí 1 000, za sušičku plných 3 000). Dopočet
    // minimálního výjezdu 1 000 Kč u celkové ceny tím není dotčený.
    MIN_ORDER_CZK: 1000,
    VALID_MONTHS: 12,             // platnost kreditu 12 měsíců
    CHANNELS_DIRECT: ["web", "telefon", "sms", "email", "socialni_site"], // nikdy Slevomat
    CHANNEL_LABELS: { web: "Web mkfresh.cz", telefon: "Telefon", sms: "SMS", email: "E-mail", socialni_site: "Sociální sítě" },
    REASON_LABELS: {
      doporuceni: "Odměna za doporučení + recenzi na Firmy.cz",
      uplatneni: "Uplatnění kreditu u objednávky",
      rucni_pripis: "Připsáno ručně",
      oprava: "Oprava záznamu",
      welcome: "Uvítací kredit po registraci",
      poukaz_rozdavaci: "Kredit z rozdávacího poukazu"
    }
  };
  // Povolené dny rezervace: Po=1, Út=2, So=6, Ne=0 (getDay).
  // POZOR: žádná sobota se předem neblokuje – 1. i 2. sobota v měsíci
  // zůstávají volné jako každý pracovní den. Blokuje se jen konkrétní
  // skladová sobota, kterou Milan ručně zadá do blocked_dates.
  var ALLOWED_DAYS = [0, 1, 2, 6];
  // Okna PŘEDPOKLÁDANÉHO příjezdu (Milan 19. 12. 2026): zákazník si
  // nevybírá přesný čas, ale 30minutové okno, kdy má Milan předpokládaně
  // dorazit na jeho adresu (např. 10:00–10:30). Přesný příjezd Milan vždy
  // ještě potvrdí telefonicky / SMS. Důvod: cesta ~20 km ≈ 25 min a práce
  // u zákazníka 2–2,5 h, takže je potřeba aspoň 30 min rezerva na přesun.
  var WINDOW_MIN = 30;       // délka okna příjezdu
  var TRAVEL_MIN = 30;       // rezerva na přesun mezi zakázkami
  var DEFAULT_JOB_MIN = 150; // výchozí délka práce 2,5 h (když není košík)
  var WINDOW_STARTS = ["8:00", "9:00", "10:00", "11:00", "12:00", "13:00", "14:00", "15:00", "16:00", "17:00"];
  // Odhad délky práce podle názvu položky kalkulačky (minuty za 1 ks):
  var ITEM_MINUTES = [
    [/autosedačka|kočárek|kocarek/i, 30],
    [/sedačka|sedacka/i, 120], [/kožená|kozena/i, 120], [/sušička|susička|pračka|pracka/i, 120],
    [/koupelna|sprch/i, 90],
    [/křeslo|kreslo/i, 60], [/matrace/i, 60], [/koberec/i, 60],
    [/židle|zidle/i, 20]
  ];
  function itemMinutes(name) {
    for (var i = 0; i < ITEM_MINUTES.length; i++) if (ITEM_MINUTES[i][0].test(name || "")) return ITEM_MINUTES[i][1];
    return 60;
  }
  function estimateJobMinutes(items) {
    if (!items || !items.length) return DEFAULT_JOB_MIN;
    var sum = 0;
    items.forEach(function (it) { sum += itemMinutes(it.name) * (it.qty || 1); });
    return Math.max(60, sum);
  }
  function toMin(t) { var p = String(t).split(":"); return parseInt(p[0], 10) * 60 + (parseInt(p[1], 10) || 0); }
  function toHM(m) { var h = Math.floor(m / 60), mm = m % 60; return h + ":" + (mm < 10 ? "0" : "") + mm; }
  function windowLabel(start) { return start + "–" + toHM(toMin(start) + WINDOW_MIN); }
  function windowOf(b) { return b.arrival_window || windowLabel(String(b.booking_time).slice(0, 5)); }
  function estEnd(b) { return toHM(toMin(String(b.booking_time).slice(0, 5)) + (b.est_minutes || DEFAULT_JOB_MIN)); }

  function fmt(n) { return Number(n || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ") + " Kč"; }
  function fmtDate(d) {
    if (!d) return "—";
    var x = new Date(d);
    return x.getDate() + ". " + (x.getMonth() + 1) + ". " + x.getFullYear();
  }
  function addMonths(date, m) { var d = new Date(date); d.setMonth(d.getMonth() + m); return d; }
  function addDays(date, n) { var d = new Date(date); d.setDate(d.getDate() + n); return d; }
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }

  // Zůstatek z pohybů: propadlé přírůstky se nepočítají, čerpání ano.
  function creditBalance(ledger) {
    var now = new Date(), sum = 0;
    (ledger || []).forEach(function (e) {
      if (e.amount > 0) { if (!e.expires_at || new Date(e.expires_at) > now) sum += e.amount; }
      else sum += e.amount;
    });
    return Math.max(0, sum);
  }
  function nearestExpiry(ledger) {
    var now = new Date(), best = null;
    (ledger || []).forEach(function (e) {
      if (e.amount > 0 && e.expires_at && new Date(e.expires_at) > now) {
        if (!best || new Date(e.expires_at) < new Date(best)) best = e.expires_at;
      }
    });
    return best;
  }
  // Maximální uplatnitelný kredit u objednávky (Milan 20. 12. 2026,
  // korekce téhož dne):
  //   min(zůstatek, 50 % ze způsobilých položek, způsobilé − 1 000 Kč)
  // Třetí člen je „podlaha čištění tepovačem": kredit smí cenu
  // samotného čištění tepovačem snížit nejníž na 1 000 Kč – za něj
  // musí zůstat zaplaceno aspoň 1 000 Kč, zbytek zakázky (nezpůsobilé
  // služby) se platí vždy v plné ceně. Když jsou způsobilé položky
  // za 1 000 Kč a méně, vyjde 0 sám od sebe (podmínka „kredit jen
  // na čištění tepovačem nad 1 000 Kč" tím platí automaticky).
  function maxCreditForOrder(balance, eligibleCzk) {
    var shareCap = Math.floor((eligibleCzk || 0) * CREDIT_RULES.MAX_SHARE);
    var floorCap = (eligibleCzk || 0) - CREDIT_RULES.MIN_ORDER_CZK;
    return Math.max(0, Math.min(balance || 0, shareCap, floorCap));
  }
  // Způsobilost položky pro kredit: jen služby čištěné tepovačem.
  // Kategorie položky (it.cat) se plní v cartItems() z panelu
  // kalkulačky, do kterého řádek patří – žádný druhý seznam služeb.
  // Navíc platí výjimky podle konkrétních položek (INELIGIBLE_ITEMS):
  // plošný koberec a kožená sedačka kredit nedostanou, i když jsou
  // v jinak způsobilé kategorii.
  function itemCreditEligible(it) {
    if (!it) return false;
    if (CREDIT_RULES.ELIGIBLE_CATS.indexOf(it.cat || "") === -1) return false;
    if (CREDIT_RULES.INELIGIBLE_ITEMS.indexOf(it.name || "") !== -1) return false;
    return true;
  }
  // Mezisoučet jen ze způsobilých položek – z něj se počítá strop
  // kreditu (50 %), ne z celé objednávky (Milan 20. 12. 2026).
  function eligibleSubtotal(items) {
    return (items || []).reduce(function (s, i) { return s + (itemCreditEligible(i) ? i.total_czk : 0); }, 0);
  }

  // ---------- Uvítací kredit (ZAPNUTO, rozhodnutí Milana 20. 12. 2026) --
  // Nový zákazník dostane při registraci WELCOME_CREDIT_CZK (config.js)
  // jako záznam 'welcome' v knize kreditů, platnost 12 měsíců. Je
  // použitelný hned od první objednávky jako běžný kredit (strop 50 %
  // ze způsobilých služeb řeší cartTotals jako u ostatního kreditu).
  var WELCOME_CZK = (typeof WELCOME_CREDIT_CZK !== "undefined") ? WELCOME_CREDIT_CZK : 200;

  // ---------- Rozdávací poukazy 200 Kč (Milan 20. 12. 2026) ----------
  // Tištěné poukazy, které Milan rozdává ZDARMA (dávka 20 ks, PDF ve
  // složce ~/workspace/mkfresh-poukazy/rozdavaci-200/). NEJSOU to
  // prodejní dárkové poukazy (MKF-DAR-…, schema-6) – ty se zadávají
  // v košíku jako předplacená částka. Rozdávací poukaz jde uplatnit
  // JEN po registraci: držitel zadá kód ve svém profilu a systém mu
  // připíše 200 Kč jako KREDIT (pohyb 'poukaz_rozdavaci') – platí
  // pro něj všechna pravidla kreditu vč. platnosti 12 měsíců od
  // připsání. Poukaz samotný jde uplatnit do data na papíře
  // (GIVEAWAY_EXPIRES_AT), max. 1 poukaz na účet, kód jen jednou.
  // V ostrém režimu totéž řeší funkce giveaway_redeem (schema-7.sql);
  // kódy dávky jsou i v INSERT bloku schema-7.sql – musí se shodovat.
  var GIVEAWAY_CZK = 200;
  var GIVEAWAY_PREFIX = "MKF-ROZ-";
  var GIVEAWAY_EXPIRES_AT = "2027-12-20T23:59:59+01:00";
  var GIVEAWAY_BATCH_CODES = [
    "MKF-ROZ-26FHG2", "MKF-ROZ-2SU4JH", "MKF-ROZ-4AUUR2", "MKF-ROZ-4EABJS",
    "MKF-ROZ-7FNVEB", "MKF-ROZ-9U7HH8", "MKF-ROZ-9UFNDU", "MKF-ROZ-A2KHF9",
    "MKF-ROZ-ANAE8R", "MKF-ROZ-CGBY8Z", "MKF-ROZ-DK5DF4", "MKF-ROZ-E7J3B7",
    "MKF-ROZ-FSCHD2", "MKF-ROZ-H3R77D", "MKF-ROZ-NJGMER", "MKF-ROZ-PUKHVN",
    "MKF-ROZ-QETN6P", "MKF-ROZ-RJKRAH", "MKF-ROZ-W7AWFU", "MKF-ROZ-WCU9DK"
  ];
  function giveawayExpired(v) { return !!(v && v.expires_at && new Date(v.expires_at).getTime() < Date.now()); }

  // ---------- Kód doporučení ----------
  // Tvar MKF-XXXXXX (6 znaků bez matoucích I/L/O/0/1). V ostrém režimu
  // kód generuje databáze při registraci (schema-4.sql), tady se
  // generuje jen v ukázkovém režimu.
  var REF_CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  function genReferralCode(existing) {
    var code, tries = 0;
    do {
      code = "MKF-";
      for (var i = 0; i < 6; i++) code += REF_CODE_CHARS[Math.floor(Math.random() * REF_CODE_CHARS.length)];
      tries++;
    } while (tries < 60 && (existing || []).some(function (u) { return (u.referral_code || "").toUpperCase() === code; }));
    return code;
  }
  function normalizeRefCode(s) { return String(s || "").trim().toUpperCase().replace(/\s+/g, ""); }
  // Adresa profilu jako jeden řádek do objednávky: „Ulice 1, 664 48 Obec".
  function profileAddressText(u) {
    if (!u) return "";
    var parts = [];
    if (u.address_street) parts.push(u.address_street);
    var cz = ((u.address_zip || "") + " " + (u.address_city || "")).trim();
    if (cz) parts.push(cz);
    return parts.join(", ");
  }

  // ---------- Úspory zákazníka (počítadlo v profilu) ----------
  // Hodnota parní dezinfekce zdarma dle ceníku – konstanta v config.js.
  var STEAM_FREE_CZK = (typeof STEAM_FREE_VALUE_CZK !== "undefined") ? STEAM_FREE_VALUE_CZK : 400;
  var ORDER_STATUS_LABELS = { ceka_na_platbu: "Čeká na platbu", zaplaceno: "Zaplaceno", po_praci: "Platba po dokončení práce", zapsano_milanem: "Zapsáno ručně", zruseno: "Zrušeno" };
  var VOUCHER_STATUS_LABELS = { vydany: "vydaný", uplatneny: "vyčerpaný", prosly: "prošlý", zruseny: "zrušený" };
  // ---------- Volba způsobu platby (Milan 20. 12. 2026) ----------
  // Zákazník si v košíku sám vybere: 'predem' = platba předem kartou
  // (Stripe Checkout, termín má jistý; payment_status ceka_na_platbu →
  // po zaplacení zaplaceno), nebo 'po_praci' = platba až po dokončení
  // práce (payment_status po_praci, žádný Stripe se nespouští).
  function selectedPayMethod() {
    var r = document.querySelector('input[name="payMethod"]:checked');
    return r && r.value === "po_praci" ? "po_praci" : "predem";
  }
  function dueLabel() {
    return selectedPayMethod() === "po_praci" ? "K zaplacení po dokončení práce" : "K zaplacení kartou";
  }
  function payConfirmText(method) {
    return method === "po_praci"
      ? " Zvolili jste platbu po práci – zaplatíte až po dokončení práce."
      : " Zvolili jste platbu předem kartou – termín máte jistý.";
  }
  // Poznámka do administrace: u webové objednávky musí být vidět, jaký
  // způsob platby zákazník zvolil. Stav 'po_praci' to říká sám svým
  // popiskem; u předplacené objednávky (čeká/zaplaceno) se doplní text.
  function payMethodNote(o) {
    if (o.channel !== "web") return "";
    if (o.payment_status === "ceka_na_platbu" || o.payment_status === "zaplaceno") return " · platba předem kartou";
    return "";
  }
  // Rozpis objednávky pro Milana před výjezdem i pro fakturu:
  // jednotlivé služby, uplatněný kredit, uplatněný poukaz (i s kódem)
  // a hlavně výsledná částka „K zaplacení". Všechna potřebná pole se
  // na objednávce ukládají (items vč. cen, credit_used_czk,
  // voucher_code + voucher_czk, amount_due_czk, payment_status =
  // způsob platby), takže z nich jde vystavit faktura, kde jsou
  // služby, sleva z kreditu i poukaz samostatné řádky.
  function orderBreakdownHtml(o) {
    var due = (o.amount_due_czk != null) ? o.amount_due_czk : (o.total_czk || 0) - (o.credit_used_czk || 0) - (o.voucher_czk || 0);
    var h = "<div style=\"margin:6px 0 2px;padding:8px 10px;background:rgba(127,127,127,.10);border-radius:10px;font-size:14px;line-height:1.5\">";
    if (o.items && o.items.length) {
      h += o.items.map(function (i) { return "<div>" + (i.qty || 1) + "× " + esc(i.name) + " — " + fmt(i.total_czk) + "</div>"; }).join("");
    }
    h += "<div>Celkem za čištění: <b>" + fmt(o.total_czk) + "</b></div>";
    if (o.credit_used_czk) h += "<div>Kredit: <b>−" + fmt(o.credit_used_czk) + "</b></div>";
    if (o.voucher_czk) h += "<div>Dárkový poukaz " + esc(o.voucher_code || "") + ": <b>−" + fmt(o.voucher_czk) + "</b></div>";
    (o.extras || []).forEach(function (x) {
      h += "<div>Příplatek na místě – " + esc(x.desc) + ": <b>+" + fmt(x.amount_czk) + "</b> <button type=\"button\" data-extra-remove=\"" + o.id + ":" + x.id + "\" title=\"Odebrat příplatek\">×</button></div>";
    });
    if (o.floor) h += "<div>Patro: <b>" + esc(o.floor) + "</b></div>";
    if (o.elevator === true || o.elevator === false) h += "<div>Výtah: <b>" + (o.elevator ? "ano" : "ne") + "</b></div>";
    h += "<div style=\"font-size:15.5px\">K zaplacení: <b>" + fmt(due + orderExtrasTotal(o)) + "</b></div></div>";
    return h;
  }
  // Příplatky na místě (zadává Milan v administraci při dokončení
  // zakázky): konečná částka = objednávka − kredit − poukaz + příplatky.
  function orderExtrasTotal(o) {
    return (o.extras || []).reduce(function (s, x) { return s + (x.amount_czk || 0); }, 0);
  }
  // Blok faktur u objednávky v administraci. U předem placené
  // objednávky: hlavní faktura „uhrazena" (k platbě kartou, neplatí se
  // znovu) + případně samostatná faktura „priplatky" jen na příplatky.
  // U platby po práci: jedna konečná faktura „uplna". Stav každé
  // faktury (číslo, částka, odeslání) se eviduje u objednávky.
  function invoiceLineHtml(inv) {
    var label = inv.kind === "uhrazena" ? "Faktura č. " + esc(inv.number) + " – uhrazená kartou"
      : inv.kind === "priplatky" ? "Faktura za příplatky č. " + esc(inv.number)
      : "Faktura č. " + esc(inv.number) + " – konečná";
    var h = "<div style=\"margin:4px 0\"><b>" + label + "</b> · " + fmt(inv.total_czk);
    if (inv.kind === "uhrazena") h += " · uhrazeno " + fmtDate(inv.paid_at || inv.issued_at) + " – <b>neplatit znovu</b>";
    else h += " · splatnost " + fmtDate(inv.due_at) + " · VS " + esc(inv.number);
    h += " · PDF: " + esc(inv.pdf_path || "");
    if (inv.sent_at) h += " · <b>Odesláno</b> " + fmtDateTime(inv.sent_at) + " na " + esc(inv.sent_to || "");
    else h += " <button type=\"button\" class=\"mini-btn\" data-invoice-send=\"" + inv.id + "\">Odeslat fakturu zákazníkovi</button>";
    return h + "</div>";
  }
  function invoiceHtml(o, invs) {
    invs = invs || [];
    var main = null, extra = null;
    invs.forEach(function (i) { if (i.kind === "priplatky") extra = i; else main = i; });
    var h = "";
    if (!main) h += "<div style=\"margin:4px 0\"><button type=\"button\" class=\"mini-btn\" data-invoice-create=\"" + o.id + "\">Vystavit fakturu</button>" + (isPrepaidOrder(o) ? " <span>(předem placeno kartou – faktura bude označená jako uhrazená, příplatky se fakturují zvlášť)</span>" : "") + "</div>";
    else h += invoiceLineHtml(main);
    if (main && isPrepaidOrder(o)) {
      if (extra) h += invoiceLineHtml(extra);
      else if (orderExtrasTotal(o) > 0) h += "<div style=\"margin:4px 0\"><button type=\"button\" class=\"mini-btn\" data-invoice-extras=\"" + o.id + "\">Vystavit fakturu jen za příplatky (" + fmt(orderExtrasTotal(o)) + ")</button></div>";
      else h += "<div style=\"margin:4px 0\">Příplatky na místě se u této objednávky fakturují samostatnou fakturou (jen řádky příplatků).</div>";
    }
    return h;
  }
  // Akční tlačítka u objednávky v administraci (audity A4 + A5):
  // „Označit jako zaplaceno" jen u platby po dokončení práce (teprve
  // tím se odečte uplatněný kredit a objednávka se započítá do úspor
  // zákazníka). „Zrušit objednávku" (vrátí uplatněný kredit i dárkový
  // poukaz a zruší rezervaci – viz DB.adminCancelOrder) je od
  // zjednodušení detailu v rozbalovací části „Podrobnosti" –
  // viz adminOrderDetailsHtml.
  function orderAdminActionsHtml(o) {
    if (o.payment_status === "zruseno") return "";
    if (o.payment_status !== "po_praci") return "";
    return "<div style=\"margin:4px 0\"><button type=\"button\" class=\"mini-btn\" data-order-paid=\"" + o.id + "\">Označit jako zaplaceno</button></div>";
  }
  // Administrace – průběh zakázky (schema-12): zóna pro fotky před/po
  // a – když je zakázka přiřazená Milanovi samotnému – i jeho
  // řidičské ovládání (jízda, fotky, hotovo). Výběr „Kdo jede",
  // sledovací odkaz a mapa jsou v rozbalovací části „Podrobnosti"
  // (adminOrderDetailsHtml).
  function adminOrderExtraHtml(o, profiles) {
    if (o.payment_status === "zruseno") return "";
    var h = "";
    if (o.assigned_to && state.user && o.assigned_to === state.user.id) h += "<div data-driverzone-admin=\"" + o.id + "\"></div>";
    h += "<div data-adminphotos=\"" + o.id + "\"></div>";
    return h;
  }
  // Administrace – rozbalovací „Podrobnosti" zakázky: výběr, kdo
  // k zákazníkovi jede (Milan nebo zaměstnanec), sledovací odkaz pro
  // zákazníka, u běžící jízdy tlačítko „Kde je – mapa" s poslední
  // polohou a zrušení objednávky.
  function adminOrderDetailsHtml(o, profiles) {
    if (o.payment_status === "zruseno") return "";
    var drivers = (profiles || []).filter(function (p) { return p.is_admin || p.role === "zamestnanec"; });
    var h = "<div class=\"assign-row\"><span><b>Kdo jede:</b></span> <select data-assign=\"" + o.id + "\" aria-label=\"Kdo jede k zákazníkovi\">";
    h += "<option value=\"\"" + (!o.assigned_to ? " selected" : "") + ">— zatím nikdo —</option>";
    drivers.forEach(function (p) { h += "<option value=\"" + p.id + "\"" + (o.assigned_to === p.id ? " selected" : "") + ">" + esc(p.full_name || p.email) + (p.is_admin ? " (Milan)" : " (zaměstnanec)") + "</option>"; });
    h += "</select>";
    if (o.ride_active) h += " <button type=\"button\" class=\"mini-btn\" data-emp-map=\"" + o.id + "\">Kde je – mapa</button> <span data-lastping=\"" + o.id + "\" style=\"font-size:13px;color:var(--muted)\"></span>";
    h += "</div>";
    if (o.tracking_token) h += "<div class=\"track-link\">Sledování pro zákazníka: https://mkfresh.cz/?sledovat=" + esc(o.tracking_token) + " <button type=\"button\" class=\"mini-btn\" data-track-copy=\"" + esc(o.tracking_token) + "\">Kopírovat odkaz</button></div>";
    h += "<div style=\"margin:6px 0 2px\"><button type=\"button\" class=\"mini-btn\" data-order-cancel=\"" + o.id + "\">Zrušit objednávku</button></div>";
    return h;
  }
  function orderFinalCzk(o) {
    var due = (o.amount_due_czk != null) ? o.amount_due_czk : (o.total_czk || 0) - (o.credit_used_czk || 0) - (o.voucher_czk || 0);
    return due + orderExtrasTotal(o);
  }
  // ---------- Přehled faktur v administraci (Milan 20. 12. 2026) -----
  // Samostatná sekce „Faktury": tabulka všech vystavených faktur
  // s filtry (datum od–do, jméno/e-mail zákazníka, částka od–do,
  // druh, stav odeslání/úhrady), součtem zobrazeného výběru a jeho
  // exportem do CSV (přehled pro daně). Data = DB.adminInvoices()
  // (tabulka invoices; ve stagingu ukázková DB). Stav úhrady se bere
  // z paid_at: druh „uhrazena" ho má vždy (zaplaceno kartou při
  // objednávce), u ostatních druhů znamená „čeká na úhradu".
  var INVOICE_KIND_LABELS = { uplna: "Úplná", uhrazena: "Uhrazená kartou", priplatky: "Příplatky" };
  var adminInvoicesCache = [];
  var lastFilteredInvoices = [];
  function invoiceDay(inv) { return String(inv.issued_at || "").slice(0, 10); }
  function currentInvoiceFilter() {
    var v = function (id) { var el = $(id); return el ? el.value : ""; };
    return {
      from: v("invFilterFrom"), to: v("invFilterTo"),
      name: v("invFilterName").trim().toLowerCase(),
      min: v("invFilterMin") === "" ? null : Number(v("invFilterMin")),
      max: v("invFilterMax") === "" ? null : Number(v("invFilterMax")),
      kind: v("invFilterKind"), status: v("invFilterStatus")
    };
  }
  function invoiceMatches(inv, f) {
    var day = invoiceDay(inv);
    if (f.from && day < f.from) return false;
    if (f.to && day > f.to) return false;
    if (f.name) {
      var hay = ((inv.customer_name || "") + " " + (inv.customer_email || "")).toLowerCase();
      if (hay.indexOf(f.name) === -1) return false;
    }
    if (f.min != null && !isNaN(f.min) && (inv.total_czk || 0) < f.min) return false;
    if (f.max != null && !isNaN(f.max) && (inv.total_czk || 0) > f.max) return false;
    if (f.kind && inv.kind !== f.kind) return false;
    if (f.status === "odeslana" && !inv.sent_at) return false;
    if (f.status === "neodeslana" && inv.sent_at) return false;
    if (f.status === "uhrazena" && !inv.paid_at) return false;
    if (f.status === "ceka" && inv.paid_at) return false;
    return true;
  }
  function filterInvoices(list, f) {
    return (list || []).filter(function (inv) { return invoiceMatches(inv, f); })
      .slice().sort(function (a, b) { return new Date(b.issued_at) - new Date(a.issued_at); });
  }
  function renderAdminInvoices() {
    var tbody = $("invTableBody"); if (!tbody) return;
    var rows = filterInvoices(adminInvoicesCache, currentInvoiceFilter());
    lastFilteredInvoices = rows;
    tbody.innerHTML = rows.length ? rows.map(function (inv) {
      var paid = inv.paid_at
        ? "Uhrazeno " + (inv.paid_via ? esc(inv.paid_via) + " " : "") + fmtDate(inv.paid_at)
        : "Čeká na úhradu · splatnost " + fmtDate(inv.due_at);
      var sent = inv.sent_at ? "Ano · " + fmtDate(inv.sent_at) : "Ne";
      var pdf = inv.pdf_path ? "<a href=\"" + esc(inv.pdf_path) + "\" target=\"_blank\" rel=\"noopener\">PDF</a>" : "—";
      return "<tr><td>" + esc(inv.number) + "</td><td>" + fmtDate(inv.issued_at) + "</td><td>" + esc(inv.customer_name || "—") + "</td><td>" + esc(INVOICE_KIND_LABELS[inv.kind] || inv.kind) + "</td><td>" + fmt(inv.total_czk) + "</td><td>" + sent + "</td><td>" + paid + "</td><td>" + pdf + "</td></tr>";
    }).join("") : "<tr><td colspan=\"8\">Žádné faktury neodpovídají filtru.</td></tr>";
    var sum = rows.reduce(function (s, inv) { return s + (inv.total_czk || 0); }, 0);
    var sumEl = $("invSummary");
    if (sumEl) sumEl.textContent = "Zobrazeno faktur: " + rows.length + " · celkem " + fmt(sum);
  }
  // CSV zobrazeného (filtrovaného) výběru – přehled pro daňovou
  // evidenci. Oddělovač „;" a BOM, ať ho český Excel otevře správně.
  function invoicesToCsv(rows) {
    var head = ["Číslo", "Datum vystavení", "Zákazník", "E-mail", "Druh", "Částka (Kč)", "Splatnost", "Stav úhrady", "Odesláno", "PDF"];
    var escCsv = function (s) { s = String(s == null ? "" : s); return /[";\n]/.test(s) ? "\"" + s.replace(/"/g, "\"\"") + "\"" : s; };
    var lines = [head.join(";")];
    (rows || []).forEach(function (inv) {
      lines.push([
        inv.number, fmtDate(inv.issued_at), inv.customer_name || "", inv.customer_email || "",
        INVOICE_KIND_LABELS[inv.kind] || inv.kind, inv.total_czk || 0, fmtDate(inv.due_at),
        inv.paid_at ? "Uhrazeno " + fmtDate(inv.paid_at) : "Čeká na úhradu",
        inv.sent_at ? fmtDate(inv.sent_at) : "Ne", inv.pdf_path || ""
      ].map(escCsv).join(";"));
    });
    return "\ufeff" + lines.join("\r\n");
  }
  function exportInvoicesCsv() {
    var blob = new Blob([invoicesToCsv(lastFilteredInvoices)], { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = "mkfresh-faktury-export.csv";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }
  // Fakturace podle způsobu platby (Milan, 20. 12. 2026):
  //  - Platba PŘEDEM kartou → faktura „uhrazena" jen na částku
  //    objednávky (po kreditu/poukazu), označená jako uhrazená kartou,
  //    BEZ výzvy k platbě. Příplatky se fakturují ZVLÁŠŤ samostatnou
  //    fakturou „priplatky" jen s řádky příplatků a QR jen na ně.
  //  - Platba AŽ PO PRÁCI → jedna jediná konečná faktura „uplna"
  //    (objednávka + příplatky) s QR na celou částku.
  function isPrepaidOrder(o) { return o.payment_status === "ceka_na_platbu" || o.payment_status === "zaplaceno"; }
  function orderDueCzk(o) {
    return (o.amount_due_czk != null) ? o.amount_due_czk : (o.total_czk || 0) - (o.credit_used_czk || 0) - (o.voucher_czk || 0);
  }
  // Řádky faktury: objednané služby, kredit jako záporný řádek, poukaz
  // jako záporný řádek i s kódem; příplatky jen když includeExtras
  // (u předem placené objednávky mají vlastní fakturu).
  function buildInvoiceLines(o, includeExtras) {
    var lines = (o.items || []).map(function (i) { return { desc: i.name, qty: i.qty || 1, amount_czk: i.total_czk }; });
    if (o.credit_used_czk) lines.push({ desc: "Sleva – kredit zákaznického účtu", qty: 1, amount_czk: -o.credit_used_czk });
    if (o.voucher_czk) lines.push({ desc: "Dárkový poukaz " + (o.voucher_code || ""), qty: 1, amount_czk: -o.voucher_czk });
    if (includeExtras) (o.extras || []).forEach(function (x) { lines.push({ desc: "Příplatek na místě – " + x.desc, qty: 1, amount_czk: x.amount_czk }); });
    return lines;
  }
  function buildExtrasLines(o) {
    return (o.extras || []).map(function (x) { return { desc: "Příplatek na místě – " + x.desc, qty: 1, amount_czk: x.amount_czk }; });
  }
  // INTEGRAČNÍ BOD (fáze 2): odeslání faktury zákazníkovi e-mailem
  // z mkfresh.brno@gmail.com udělá serverová funkce (PDF příloha) –
  // web sám e-maily neposílá. Ve stagingu se jen zaznamená odeslání
  // (kdy a komu) k faktuře v administraci.
  function sendInvoiceEmail(invoice) {
    return Promise.resolve({ staged: true, to: invoice.customer_email });
  }
  var BOOKING_STATUS_LABELS = { nova: "Nová", potvrzena: "Potvrzená", hotovo: "Hotovo", zrusena: "Zrušená" };
  // Za „dokončenou" se pro úspory počítá objednávka zaplacená, nebo
  // Milanem zapsaná přímá objednávka (telefon/SMS/e-mail/sítě).
  function orderDone(o) { return o.payment_status === "zaplaceno" || o.payment_status === "zapsano_milanem"; }
  function orderSaved(o) {
    var s = 0;
    if (orderDone(o)) s += o.credit_used_czk || 0;   // uplatněný kredit
    if (o.steam_free_applied) s += STEAM_FREE_CZK;   // pára zdarma se využila
    return s;
  }
  function totalSaved(orders) {
    return (orders || []).reduce(function (sum, o) { return sum + orderSaved(o); }, 0);
  }

  // ---------- Nedokončené košíky a připomínkový e-mail ----------
  // Po ABANDONED_CART_HOURS hodinách nečinnosti (config.js, výchozí 24)
  // patří zákazníkovi jeden připomínkový e-mail. Web e-maily neposílá –
  // jen ukládá košíky (DB.saveCart) a tady se vyhodnocuje, komu by
  // připomínka patřila; odeslání v ostrém provozu dělá Edge Function
  // (viz schema-3.sql a brief).
  var ABANDONED_HOURS = (typeof ABANDONED_CART_HOURS !== "undefined") ? ABANDONED_CART_HOURS : 24;
  function cartReminderDue(cart, now) {
    if (!cart || !cart.items || !cart.items.length) return false; // prázdný košík se nepřipomíná
    if (!cart.email) return false;                               // bez e-mailu není kam psát
    if (cart.reminder_sent_at) return false;                      // jen jednou na košík
    return (now - new Date(cart.updated_at)) >= ABANDONED_HOURS * 3600 * 1000;
  }
  function fmtDateTime(d) {
    if (!d) return "—";
    var x = new Date(d);
    return fmtDate(d) + " " + x.getHours() + ":" + (x.getMinutes() < 10 ? "0" : "") + x.getMinutes();
  }

  // =====================================================================
  // Datová vrstva – dvě implementace se stejným rozhraním:
  //   DB.*  = Supabase (ostré), DemoDB.* = localStorage (ukázkový režim)
  // =====================================================================
  var LS_KEY = "mkfresh_demo_v4"; // v4: kódy doporučení, adresy v profilech, uvítací kredit
  function seedFutureDate(dow, minDays) {
    var d = new Date(); d.setDate(d.getDate() + minDays);
    while (d.getDay() !== dow) d.setDate(d.getDate() + 1);
    return d.toISOString().slice(0, 10);
  }
  // Migrace ukázkových dat na schéma 12 (20. 12. 2026): role účtů,
  // ukázkový zaměstnanec, přiřazení/sledovací token/stav práce u
  // objednávek, tabulky pingů a fotek. Běží jen jednou (db.schemaV).
  // Migrace ukázkových dat na schéma 14 (20. 12. 2026): zůstatková
  // hodnota poukazů – dosavadním poukazům se doplní remaining_czk /
  // redeemed_czk podle stavu a prázdný seznam čerpání (redemptions).
  function demoMigrate14(db) {
    if (!db || db.schemaV >= 14) return db;
    db = demoMigrate12(db);
    (db.vouchers || []).forEach(function (v) {
      if (v.remaining_czk == null) v.remaining_czk = v.status === "uplatneny" ? 0 : v.value_czk;
      if (v.redeemed_czk == null) v.redeemed_czk = v.value_czk - v.remaining_czk;
      if (!Array.isArray(v.redemptions)) v.redemptions = [];
    });
    db.schemaV = 14;
    return db;
  }
  function demoMigrate12(db) {
    if (!db || db.schemaV >= 12) return db;
    db.users = db.users || [];
    db.users.forEach(function (u) { if (!u.role) u.role = u.is_admin ? "admin" : "zakaznik"; });
    if (!db.users.some(function (u) { return u.id === "demo-zamestnanec"; })) {
      db.users.push({ id: "demo-zamestnanec", email: "zamestnanec@ukazka.cz", pass: "ukazka", full_name: "Ukázkový Pracovník", phone: "+420 777 000 333", is_admin: false, role: "zamestnanec", referral_code: "MKF-ZAM001", address_street: "Zámecká 1", address_city: "Nymburk", address_zip: "288 02" });
    }
    db.orders = db.orders || [];
    db.orders.forEach(function (o) {
      if (o.assigned_to === undefined) o.assigned_to = null;
      if (!o.tracking_token) o.tracking_token = "demo-token-" + o.id;
      if (!o.work_status) o.work_status = "nova";
      if (o.ride_active === undefined) o.ride_active = false;
      if (o.ride_started_at === undefined) o.ride_started_at = null;
      if (o.ride_ended_at === undefined) o.ride_ended_at = null;
      if (o.floor === undefined) o.floor = null;
      if (o.elevator === undefined) o.elevator = null;
    });
    // Ukázkové zakázky pro zaměstnance a pro Milana jako řidiče
    // (úterky – nekolidují s testy rezervací, které jedou Po/So).
    if (!db.orders.some(function (o) { return o.id === "o-seed-zam1"; })) {
      db.orders.push(
        { id: "o-seed-zam1", user_id: null, channel: "web", assigned_to: "demo-zamestnanec", tracking_token: "ukazka-token-novak", work_status: "nova", ride_active: false, ride_started_at: null, ride_ended_at: null,
          items: [{ name: "Sedačka tvar L", qty: 1, unit_price_czk: 1600, total_czk: 1600 }], total_czk: 1600, credit_used_czk: 0, amount_due_czk: 1600, payment_status: "po_praci", steam_free_applied: false,
          customer_name: "Rodina Nováková", customer_address: "Kounicova 25, Brno", customer_phone: "+420 777 111 222", floor: "3", elevator: true, created_at: new Date().toISOString() },
        { id: "o-seed-zam2", user_id: null, channel: "web", assigned_to: "demo-zamestnanec", tracking_token: "ukazka-token-dvorak", work_status: "nova", ride_active: false, ride_started_at: null, ride_ended_at: null,
          items: [{ name: "Matrace 160×200", qty: 1, unit_price_czk: 1250, total_czk: 1250 }], total_czk: 1250, credit_used_czk: 0, amount_due_czk: 1250, payment_status: "po_praci", steam_free_applied: false,
          customer_name: "Paní Dvořáková", customer_address: "Lidická 40, Brno", customer_phone: "+420 777 333 444", floor: "1", elevator: false, created_at: new Date().toISOString() },
        { id: "o-seed-milan1", user_id: null, channel: "web", assigned_to: "demo-milan", tracking_token: "ukazka-token-svoboda", work_status: "nova", ride_active: false, ride_started_at: null, ride_ended_at: null,
          items: [{ name: "Sedačka 3místná", qty: 1, unit_price_czk: 1300, total_czk: 1300 }], total_czk: 1300, credit_used_czk: 0, amount_due_czk: 1300, payment_status: "po_praci", steam_free_applied: false,
          customer_name: "Pan Svoboda", customer_address: "Veveří 10, Brno", customer_phone: "+420 777 555 666", floor: null, elevator: null, created_at: new Date().toISOString() }
      );
      db.bookings = db.bookings || [];
      db.bookings.push(
        { id: "b-seed-zam1", order_id: "o-seed-zam1", user_id: null, booking_date: seedFutureDate(2, 37), booking_time: "10:00", arrival_window: "10:00–10:30", arrival_end: "10:30", est_minutes: 120, status: "nova", created_at: new Date().toISOString() },
        { id: "b-seed-zam2", order_id: "o-seed-zam2", user_id: null, booking_date: seedFutureDate(2, 44), booking_time: "14:00", arrival_window: "14:00–14:30", arrival_end: "14:30", est_minutes: 90, status: "nova", created_at: new Date().toISOString() },
        { id: "b-seed-milan1", order_id: "o-seed-milan1", user_id: null, booking_date: seedFutureDate(2, 37), booking_time: "14:00", arrival_window: "14:00–14:30", arrival_end: "14:30", est_minutes: 120, status: "nova", created_at: new Date().toISOString() }
      );
    }
    if (!db.pings) db.pings = [];
    if (!db.orderPhotos) db.orderPhotos = [];
    db.schemaV = 12;
    return db;
  }
  function demoLoad() {
    try { var raw = localStorage.getItem(LS_KEY); if (raw) { var parsed = JSON.parse(raw); var needMig = !(parsed.schemaV >= 14); parsed = demoMigrate14(parsed); if (needMig) localStorage.setItem(LS_KEY, JSON.stringify(parsed)); return parsed; } } catch (e) {}
    var seed = {
      users: [
        { id: "demo-milan", email: "milan@mkfresh.cz", pass: "admin", full_name: "Milan Kocmánek", phone: "+420 792 256 515", is_admin: true, referral_code: "MKF-MILAN1", address_street: "Nové sady 988/2", address_city: "Brno", address_zip: "602 00" },
        { id: "demo-zakaznik", email: "zakaznik@ukazka.cz", pass: "ukazka", full_name: "Ukázkový Zákazník", phone: "+420 777 000 111", is_admin: false, referral_code: "MKF-UKAZKA", address_street: "Ukázková 12", address_city: "Brno", address_zip: "602 00" },
        { id: "demo-novy", email: "novy@ukazka.cz", pass: "ukazka", full_name: "Nový Doporučený", phone: "+420 777 000 222", is_admin: false, referral_code: "MKF-NOVY01", address_street: "Nová 3", address_city: "Brno", address_zip: "612 00" }
      ],
      ledger: [
        { id: "l1", user_id: "demo-zakaznik", amount: 200, reason: "doporuceni", created_at: new Date(Date.now() - 20 * 864e5).toISOString(), expires_at: addMonths(new Date(), 11).toISOString() },
        { id: "l2", user_id: "demo-zakaznik", amount: 200, reason: "doporuceni", created_at: new Date(Date.now() - 5 * 864e5).toISOString(), expires_at: addMonths(new Date(), 12).toISOString() }
      ],
      referrals: [
        { id: "r1", referrer_id: "demo-zakaznik", referred_id: "demo-novy", review_confirmed: true, first_cleaning_done: true, steam_free: true, status: "credited", created_at: new Date(Date.now() - 5 * 864e5).toISOString() }
      ],
      // Ukázková historie zákazníka: jedna MINULÁ hotová objednávka
      // (zaplacená, uplatněný kredit 200 Kč + využitá pára zdarma → do
      // počítadla úspor dá 200 + 400 = 600 Kč) a jedna NAPOJENÁ budoucí
      // rezervace (úterý, okno příjezdu 14:00–14:30), ať je v profilu
      // vidět obojí. Úterní termín nekoliduje s testy (ty jedou Po/So).
      orders: [
        { id: "o-seed-minula", user_id: "demo-zakaznik", channel: "web",
          items: [{ name: "Sedačka 3místná", qty: 1, unit_price_czk: 1300, total_czk: 1300 }],
          total_czk: 1300, credit_used_czk: 200, amount_due_czk: 1100,
          payment_status: "zaplaceno", steam_free_applied: true,
          customer_name: "Ukázkový Zákazník", created_at: new Date(Date.now() - 30 * 864e5).toISOString() },
        { id: "o-seed-planovana", user_id: "demo-zakaznik", channel: "web",
          items: [{ name: "Sedačka tvar L", qty: 1, unit_price_czk: 1600, total_czk: 1600 }],
          total_czk: 1600, credit_used_czk: 0, amount_due_czk: 1600,
          payment_status: "ceka_na_platbu", steam_free_applied: false,
          customer_name: "Ukázkový Zákazník", created_at: new Date().toISOString() }
      ],
      bookings: [
        { id: "b-seed-planovana", order_id: "o-seed-planovana", user_id: "demo-zakaznik",
          booking_date: seedFutureDate(2, 9), booking_time: "14:00",
          arrival_window: "14:00–14:30", arrival_end: "14:30", est_minutes: 120,
          status: "nova", created_at: new Date().toISOString() }
      ],
      // Screenshoty recenzí z Firmy.cz (ukázkový režim): ukládá se data
      // URL obrázku; status 'ceka' = čeká na ověření Milanem.
      reviewProofs: [],
      // Nedokončené košíky (ukázkový režim): jeden řádek na zákazníka /
      // e-mail hosta – { user_id, email, items, total_czk, updated_at,
      // reminder_sent_at }. Připomínka se jen vyhodnocuje, neodesílá.
      carts: [],
      // Dárkové poukazy koupené na webu (ukázkový režim): { id, code,
      // type, value_czk, buyer_email, buyer_name, status, issued_at,
      // expires_at, redeemed_order_id, redeemed_at }.
      vouchers: [],
      // Faktury vystavené z administrace (ukázkový režim) + čítač
      // osmimístné číselné řady pro celé IČO. Start 20260009 = další
      // číslo po ručně vystavených fakturách (poslední 20260008);
      // v ostrém režimu drží řadu tabulka invoice_counter (schema-8).
      invoices: [],
      invoiceSeq: 20260009,
      // Žádná předem blokovaná sobota: 1. i 2. sobota v měsíci zůstávají
      // volné. Blokaci konkrétní skladové soboty přidává až Milan v adminu.
      blocked: [],
      session: null
    };
    seed = demoMigrate14(seed);
    localStorage.setItem(LS_KEY, JSON.stringify(seed));
    return seed;
  }
  function demoSave(db) { localStorage.setItem(LS_KEY, JSON.stringify(db)); }
  function uid(p) { return (p || "id") + "-" + Math.random().toString(36).slice(2, 10); }

  var DemoDB = {
    // Registrace: založí účet (vč. vlastního kódu doporučení a adresy
    // čištění), hned připíše uvítací kredit a – když nový zákazník
    // zadá platný kód doporučení – sama založí záznam doporučení
    // (status 'pending', source 'kod'; potvrzení a odměnu oběma pak
    // dělá Milan v administraci). Neznámý kód registraci nezastaví,
    // jen se u pole ukáže hláška (referral.status = 'unknown').
    signUp: function (email, pass, name, phone, address, refCode) {
      var db = demoLoad();
      if (db.users.some(function (u) { return u.email === email; })) return Promise.reject(new Error("Účet s tímto e-mailem už existuje."));
      var u = {
        id: uid("u"), email: email, pass: pass, full_name: name, phone: phone,
        address_street: (address && address.street) || "", address_city: (address && address.city) || "", address_zip: (address && address.zip) || "",
        referral_code: genReferralCode(db.users), is_admin: false
      };
      db.users.push(u);
      var now = new Date();
      db.ledger.push({ id: uid("l"), user_id: u.id, amount: WELCOME_CZK, reason: "welcome", created_at: now.toISOString(), expires_at: addMonths(now, CREDIT_RULES.VALID_MONTHS).toISOString() });
      var referral = { status: "none" };
      var codeIn = normalizeRefCode(refCode);
      if (codeIn) {
        var referrer = db.users.filter(function (x) { return x.id !== u.id && normalizeRefCode(x.referral_code) === codeIn; })[0];
        if (referrer) {
          db.referrals.push({ id: uid("r"), referrer_id: referrer.id, referred_id: u.id, review_confirmed: false, first_cleaning_done: false, steam_free: false, status: "pending", source: "kod", created_at: now.toISOString() });
          referral = { status: "linked", referrer_name: referrer.full_name || referrer.email };
        } else referral = { status: "unknown" };
      }
      db.session = u.id; demoSave(db);
      return Promise.resolve({ user: publicUser(u), referral: referral });
    },
    // Překlad kódu doporučení na zákazníka (jen pro hlášku u pole při
    // registraci – samotné spárování dělá až signUp).
    findReferrerByCode: function (code) {
      var db = demoLoad();
      var c = normalizeRefCode(code);
      var u = db.users.filter(function (x) { return normalizeRefCode(x.referral_code) === c; })[0];
      return Promise.resolve(u ? publicUser(u) : null);
    },
    // Úprava telefonu a adresy čištění ve vlastním profilu.
    updateProfile: function (userId, data) {
      var db = demoLoad();
      db.users.forEach(function (x) {
        if (x.id === userId) {
          if (data.phone != null) x.phone = data.phone;
          if (data.street != null) x.address_street = data.street;
          if (data.city != null) x.address_city = data.city;
          if (data.zip != null) x.address_zip = data.zip;
        }
      });
      demoSave(db);
      var u = db.users.filter(function (x) { return x.id === userId; })[0];
      return Promise.resolve(u ? publicUser(u) : null);
    },
    signIn: function (email, pass) {
      var db = demoLoad();
      var u = db.users.filter(function (x) { return x.email === email && x.pass === pass; })[0];
      if (!u) return Promise.reject(new Error("Špatný e-mail nebo heslo."));
      db.session = u.id; demoSave(db);
      return Promise.resolve(publicUser(u));
    },
    signOut: function () { var db = demoLoad(); db.session = null; demoSave(db); return Promise.resolve(); },
    sessionUser: function () {
      var db = demoLoad();
      var u = db.users.filter(function (x) { return x.id === db.session; })[0];
      return Promise.resolve(u ? publicUser(u) : null);
    },
    myLedger: function (userId) { var db = demoLoad(); return Promise.resolve(db.ledger.filter(function (e) { return e.user_id === userId; })); },
    myReferralCount: function (userId) { var db = demoLoad(); return Promise.resolve(db.referrals.filter(function (r) { return r.referrer_id === userId && r.status === "credited"; }).length); },
    // Nevyužitý nárok na parní dezinfekci zdarma z odměny za doporučení:
    // připsané odměny (steam_free) pro obě strany mínus objednávky,
    // kde už byla pára zdarma využita (steam_free_applied).
    mySteamFreeAvailable: function (userId) {
      var db = demoLoad();
      var entitled = db.referrals.filter(function (r) { return (r.referrer_id === userId || r.referred_id === userId) && r.status === "credited" && r.steam_free; }).length;
      var used = db.orders.filter(function (o) { return o.user_id === userId && o.steam_free_applied; }).length;
      return Promise.resolve(entitled > used);
    },
    myOrders: function (userId) { var db = demoLoad(); return Promise.resolve(db.orders.filter(function (o) { return o.user_id === userId; })); },
    myBookings: function (userId) { var db = demoLoad(); return Promise.resolve(db.bookings.filter(function (b) { return b.user_id === userId; })); },
    blockedDates: function () { var db = demoLoad(); return Promise.resolve(db.blocked.slice()); },
    // Obsazenost dne bez osobních údajů (jen čas + délka) – pro okna příjezdu.
    dayBookings: function (date) {
      var db = demoLoad();
      return Promise.resolve(db.bookings.filter(function (b) { return b.booking_date === date && b.status !== "zrusena"; })
        .map(function (b) { return { booking_date: b.booking_date, booking_time: String(b.booking_time).slice(0, 5), est_minutes: b.est_minutes || DEFAULT_JOB_MIN }; }));
    },
    createOrder: function (order, booking) {
      var db = demoLoad();
      order.id = uid("o"); order.created_at = new Date().toISOString();
      db.orders.push(order);
      if (booking) { booking.id = uid("b"); booking.order_id = order.id; booking.user_id = order.user_id; booking.status = "nova"; booking.created_at = order.created_at; db.bookings.push(booking); }
      // Odečet kreditu (audit A5): u objednávky „po práci" se kredit
      // NEODEČÍTÁ už při odeslání – odečte se až ve chvíli, kdy Milan
      // v administraci označí objednávku jako zaplacenou
      // (adminMarkOrderPaid). Stejně to v ostrém režimu dělá server
      // (webhook u platby předem, Milanovo potvrzení u platby po
      // práci). U ostatních stavů (předem kartou, Milanem zapsaná
      // přímá objednávka) se v ukázce odečítá hned jako dosud.
      if (order.credit_used_czk > 0 && order.payment_status !== "po_praci") db.ledger.push({ id: uid("l"), user_id: order.user_id, amount: -order.credit_used_czk, reason: "uplatneni", order_id: order.id, created_at: order.created_at, expires_at: null });
      demoSave(db);
      return Promise.resolve(order);
    },
    // Objednávka hosta bez registrace: v ukázkovém režimu stejné
    // uložení jako createOrder (user_id = null, kredit vždy 0).
    // V ostrém režimu ji zakládá serverová funkce přes endpoint.
    createGuestOrder: function (order, booking) { return DemoDB.createOrder(order, booking); },
    adminProfiles: function () { var db = demoLoad(); return Promise.resolve(db.users.map(publicUser)); },
    adminAllLedger: function () { var db = demoLoad(); return Promise.resolve(db.ledger.slice()); },
    adminRecent: function () { var db = demoLoad(); return Promise.resolve({ orders: db.orders.slice(-10).reverse(), bookings: db.bookings.slice(-10).reverse() }); },
    // Pravidlo jedné recenze (Milan 20. 12. 2026): recenze na Firmy.cz
    // stačí napsat JEN JEDNOU. Má zákazník už ověřenou recenzi
    // z dřívějška? Pozná se podle ověřeného screenshotu recenze
    // (reviewProofs se stavem 'overeno') nebo podle dřív připsané
    // odměny za doporučení (záznam s review_confirmed).
    referrerHasVerifiedReview: function (userId) {
      var db = demoLoad();
      var proof = (db.reviewProofs || []).some(function (p) { return p.user_id === userId && p.status === "overeno"; });
      var ref = db.referrals.some(function (r) { return r.referrer_id === userId && r.review_confirmed; });
      return Promise.resolve(proof || ref);
    },
    adminConfirmReferral: function (referrerId, referredId) {
      var db = demoLoad();
      // Pojistka proti dvojímu připsání (audit A1): když už pro tuto
      // dvojici existuje připsaná odměna ('credited'), druhé potvrzení
      // se odmítne – odměna se nesmí připsat dvakrát (druhý klik,
      // potvrzení jednou přes kódový záznam a podruhé ručně apod.).
      if (db.referrals.some(function (r) { return r.referrer_id === referrerId && r.referred_id === referredId && r.status === "credited"; })) {
        return Promise.reject(new Error("Odměna za doporučení mezi těmito zákazníky už byla připsána – podruhé ji připsat nejde."));
      }
      var now = new Date().toISOString(), exp = addMonths(new Date(), CREDIT_RULES.VALID_MONTHS).toISOString();
      // Když záznam doporučení už existuje z registrace přes kód
      // (status 'pending'), jen se potvrdí – nezakládá se duplicitní.
      var ref = db.referrals.filter(function (r) { return r.referrer_id === referrerId && r.referred_id === referredId && r.status === "pending"; })[0];
      if (ref) {
        ref.review_confirmed = true; ref.first_cleaning_done = true; ref.steam_free = true; ref.status = "credited"; ref.credited_at = now;
      } else {
        ref = { id: uid("r"), referrer_id: referrerId, referred_id: referredId, review_confirmed: true, first_cleaning_done: true, steam_free: true, status: "credited", source: "admin", created_at: now, credited_at: now };
        db.referrals.push(ref);
      }
      // Screenshot recenze doporučujícího se tím považuje za ověřený.
      (db.reviewProofs || []).forEach(function (p) { if (p.user_id === referrerId && p.status === "ceka") p.status = "overeno"; });
      [referrerId, referredId].forEach(function (u) {
        db.ledger.push({ id: uid("l"), user_id: u, amount: CREDIT_RULES.REWARD_CZK, reason: "doporuceni", referral_id: ref.id, created_at: now, expires_at: exp });
      });
      demoSave(db);
      return Promise.resolve(ref);
    },
    adminAddBlocked: function (date, note) { var db = demoLoad(); if (!db.blocked.some(function (b) { return b.date === date; })) db.blocked.push({ date: date, note: note || "" }); demoSave(db); return Promise.resolve(); },
    adminRemoveBlocked: function (date) { var db = demoLoad(); db.blocked = db.blocked.filter(function (b) { return b.date !== date; }); demoSave(db); return Promise.resolve(); },
    // Screenshot recenze: v ukázkovém režimu se ukládá data URL obrázku
    // a v profilu i administraci se ukazuje jeho náhled.
    uploadReviewProof: function (userId, dataUrl) {
      var db = demoLoad();
      var proof = { id: uid("p"), user_id: userId, img: dataUrl, status: "ceka", created_at: new Date().toISOString() };
      db.reviewProofs = (db.reviewProofs || []).filter(function (p) { return p.user_id !== userId; });
      db.reviewProofs.push(proof); demoSave(db);
      return Promise.resolve(proof);
    },
    myReviewProof: function (userId) {
      var db = demoLoad();
      var mine = (db.reviewProofs || []).filter(function (p) { return p.user_id === userId; });
      return Promise.resolve(mine.length ? mine[mine.length - 1] : null);
    },
    adminReviewProofs: function () { var db = demoLoad(); return Promise.resolve((db.reviewProofs || []).slice().reverse()); },
    adminSetSteamFree: function (orderId, value) {
      var db = demoLoad();
      db.orders.forEach(function (o) { if (o.id === orderId) o.steam_free_applied = !!value; });
      demoSave(db); return Promise.resolve();
    },
    // Označit objednávku „po práci" jako zaplacenou (audit A5): teprve
    // v tu chvíli se odečte uplatněný kredit (pohyb 'uplatneni') –
    // do té doby kredit zákazníkovi zůstává. Teprve od zaplacení se
    // objednávka taky počítá do úspor zákazníka (orderDone). Akce je
    // idempotentní: druhé kliknutí kredit znovu neodečte.
    adminMarkOrderPaid: function (orderId) {
      var db = demoLoad();
      var o = db.orders.filter(function (x) { return x.id === orderId; })[0];
      if (!o) return Promise.reject(new Error("Objednávka nenalezena"));
      if (o.payment_status === "zaplaceno") return Promise.resolve(o);
      if (o.payment_status !== "po_praci") return Promise.reject(new Error("Jako zaplacenou jde označit jen objednávku s platbou po dokončení práce."));
      o.payment_status = "zaplaceno";
      var already = db.ledger.some(function (e) { return e.order_id === o.id && e.reason === "uplatneni"; });
      if (o.credit_used_czk > 0 && o.user_id && !already) {
        db.ledger.push({ id: uid("l"), user_id: o.user_id, amount: -o.credit_used_czk, reason: "uplatneni", order_id: o.id, created_at: new Date().toISOString(), expires_at: null });
      }
      demoSave(db);
      return Promise.resolve(o);
    },
    // Zrušit objednávku (audit A4, jen admin): uplatněný kredit se
    // vrátí kladným pohybem 'oprava' (jen když byl skutečně odečtený
    // – u nezaplacené objednávky „po práci" odečtený nebyl, takže se
    // nic nevrací), uplatněný dárkový poukaz se uvolní zpět do stavu
    // 'vydany' a odváže od objednávky, rezervace se zruší a
    // objednávka se označí 'zruseno'. Vrácení peněz u předem placené
    // objednávky (refund přes Stripe) řeší serverová část, ne web.
    adminCancelOrder: function (orderId) {
      var db = demoLoad();
      var o = db.orders.filter(function (x) { return x.id === orderId; })[0];
      if (!o) return Promise.reject(new Error("Objednávka nenalezena"));
      if (o.payment_status === "zruseno") return Promise.reject(new Error("Objednávka už je zrušená."));
      var deducted = db.ledger.some(function (e) { return e.order_id === o.id && e.reason === "uplatneni" && e.amount < 0; });
      var returned = db.ledger.some(function (e) { return e.order_id === o.id && e.reason === "oprava" && e.amount > 0; });
      if (o.credit_used_czk > 0 && o.user_id && deducted && !returned) {
        db.ledger.push({ id: uid("l"), user_id: o.user_id, amount: o.credit_used_czk, reason: "oprava", order_id: o.id, created_at: new Date().toISOString(), expires_at: addMonths(new Date(), CREDIT_RULES.VALID_MONTHS).toISOString() });
      }
      if (o.voucher_code) {
        var v = (db.vouchers || []).filter(function (x) { return x.code === o.voucher_code; })[0];
        if (v) releaseVoucherDraw(db, v, o);
      }
      db.bookings.forEach(function (b) { if (b.order_id === o.id) b.status = "zrusena"; });
      o.payment_status = "zruseno";
      demoSave(db);
      return Promise.resolve(o);
    },
    // Příplatky na místě: řádky (popis + částka) na objednávce.
    adminAddExtra: function (orderId, desc, amount) {
      var db = demoLoad();
      db.orders.forEach(function (o) {
        if (o.id === orderId) { o.extras = o.extras || []; o.extras.push({ id: uid("x"), desc: desc, amount_czk: amount }); }
      });
      demoSave(db); return Promise.resolve();
    },
    adminRemoveExtra: function (orderId, extraId) {
      var db = demoLoad();
      db.orders.forEach(function (o) { if (o.id === orderId) o.extras = (o.extras || []).filter(function (x) { return x.id !== extraId; }); });
      demoSave(db); return Promise.resolve();
    },
    adminInvoices: function () { var db = demoLoad(); return Promise.resolve((db.invoices || []).slice()); },
    // Vystavení faktury: číslo z jedné osmimístné řady pro celé IČO
    // (čítač invoiceSeq / v ostrém režimu invoice_counter), VS = číslo
    // faktury, splatnost 14 dní. Pro jednu objednávku vznikne jen jedna
    // faktura – opakované kliknutí vrátí tu existující, číslo se
    // neposune ani nepřepíše.
    adminCreateInvoice: function (orderId) {
      var db = demoLoad();
      db.invoices = db.invoices || [];
      var existing = db.invoices.filter(function (i) { return i.order_id === orderId && i.kind !== "priplatky"; })[0];
      if (existing) return Promise.resolve(existing);
      var o = db.orders.filter(function (x) { return x.id === orderId; })[0];
      if (!o) return Promise.reject(new Error("Objednávka nenalezena"));
      var user = db.users.filter(function (u) { return u.id === o.user_id; })[0];
      var prepaid = isPrepaidOrder(o);
      var number = String(db.invoiceSeq || 20260009); db.invoiceSeq = (db.invoiceSeq || 20260009) + 1;
      var issued = new Date();
      var inv = {
        id: uid("inv"), number: number, order_id: o.id, user_id: o.user_id || null,
        kind: prepaid ? "uhrazena" : "uplna",
        customer_name: o.customer_name || (user ? user.full_name : ""),
        customer_email: (user && user.email) || o.customer_email || o.email || "",
        lines: prepaid ? buildInvoiceLines(o, false) : buildInvoiceLines(o, true),
        total_czk: prepaid ? orderDueCzk(o) : orderFinalCzk(o),
        paid_at: prepaid ? issued.toISOString() : null, paid_via: prepaid ? "kartou" : null,
        issued_at: issued.toISOString(), due_at: addDays(issued, 14).toISOString(),
        pdf_path: "faktury/faktura-" + number + ".pdf", sent_at: null, sent_to: null
      };
      db.invoices.push(inv); demoSave(db);
      return Promise.resolve(inv);
    },
    // Samostatná faktura jen na příplatky – jen u předem placených
    // objednávek (u platby po práci jsou příplatky v konečné faktuře).
    adminCreateExtrasInvoice: function (orderId) {
      var db = demoLoad();
      db.invoices = db.invoices || [];
      var existing = db.invoices.filter(function (i) { return i.order_id === orderId && i.kind === "priplatky"; })[0];
      if (existing) return Promise.resolve(existing);
      var o = db.orders.filter(function (x) { return x.id === orderId; })[0];
      if (!o) return Promise.reject(new Error("Objednávka nenalezena"));
      if (!isPrepaidOrder(o)) return Promise.reject(new Error("Příplatky se fakturují zvlášť jen u předem placených objednávek"));
      if (!orderExtrasTotal(o)) return Promise.reject(new Error("Objednávka nemá žádné příplatky"));
      var user = db.users.filter(function (u) { return u.id === o.user_id; })[0];
      var number = String(db.invoiceSeq || 20260009); db.invoiceSeq = (db.invoiceSeq || 20260009) + 1;
      var issued = new Date();
      var inv = {
        id: uid("inv"), number: number, order_id: o.id, user_id: o.user_id || null,
        kind: "priplatky",
        customer_name: o.customer_name || (user ? user.full_name : ""),
        customer_email: (user && user.email) || o.customer_email || o.email || "",
        lines: buildExtrasLines(o), total_czk: orderExtrasTotal(o),
        paid_at: null, paid_via: null,
        issued_at: issued.toISOString(), due_at: addDays(issued, 14).toISOString(),
        pdf_path: "faktury/faktura-" + number + ".pdf", sent_at: null, sent_to: null
      };
      db.invoices.push(inv); demoSave(db);
      return Promise.resolve(inv);
    },
    // Odeslání faktury: ve stagingu se zaznamená kdy a komu; ostré
    // odeslání PDF e-mailem řeší serverová funkce (sendInvoiceEmail).
    adminSendInvoice: function (invoiceId) {
      var db = demoLoad();
      var inv = (db.invoices || []).filter(function (i) { return i.id === invoiceId; })[0];
      if (!inv) return Promise.reject(new Error("Faktura nenalezena"));
      return sendInvoiceEmail(inv).then(function () {
        inv.sent_at = new Date().toISOString(); inv.sent_to = inv.customer_email;
        demoSave(db); return inv;
      });
    },
    // Nedokončené košíky (ukázkový režim): klíč řádku je user_id, u hosta
    // jeho e-mail. reminder_sent_at se při změnách košíku zachovává –
    // připomínka se posílá jen jednou na košík.
    saveCart: function (cart) {
      var db = demoLoad();
      db.carts = db.carts || [];
      if (!cart.items || !cart.items.length) return DemoDB.clearCart(cart.user_id, cart.email);
      var emailLc = String(cart.email || "").toLowerCase();
      var key = cart.user_id || ("email:" + emailLc);
      var keyOf = function (c) { return c.user_id || ("email:" + String(c.email || "").toLowerCase()); };
      var prev = null;
      db.carts.forEach(function (c) { if (keyOf(c) === key) prev = c; });
      // Když se host později přihlásí, jeho hostovský řádek se stejným
      // e-mailem se zahodí – košík dál žije pod účtem (jedna připomínka).
      db.carts = db.carts.filter(function (c) { return keyOf(c) === key || !cart.user_id || !!c.user_id || String(c.email || "").toLowerCase() !== emailLc; });
      var row = {
        user_id: cart.user_id || null, email: cart.email || "",
        items: cart.items, total_czk: cart.total_czk || 0,
        updated_at: new Date().toISOString(),
        reminder_sent_at: prev ? (prev.reminder_sent_at || null) : null
      };
      var idx = -1;
      db.carts.forEach(function (c, i) { if (keyOf(c) === key) idx = i; });
      if (idx >= 0) db.carts[idx] = row; else db.carts.push(row);
      demoSave(db);
      return Promise.resolve(row);
    },
    clearCart: function (userId, email) {
      var db = demoLoad();
      var key = userId || ("email:" + String(email || "").toLowerCase());
      db.carts = (db.carts || []).filter(function (c) { return (c.user_id || ("email:" + String(c.email || "").toLowerCase())) !== key; });
      demoSave(db); return Promise.resolve();
    },
    adminCarts: function () { var db = demoLoad(); return Promise.resolve((db.carts || []).slice().reverse()); },
    // Dárkové poukazy (ukázkový režim): nákup rovnou vydá poukaz –
    // platba kartou se ve stagingu jen simuluje (startVoucherCheckout).
    // Kredit se u nákupu NIKDY neuplatňuje: cena je vždy plná a žádný
    // záznam v knize kreditů kvůli nákupu poukazu nevzniká.
    buyVoucher: function (data) {
      var db = demoLoad();
      db.vouchers = db.vouchers || [];
      var v = {
        id: uid("voucher"), code: genVoucherCode(db.vouchers.map(function (x) { return x.code; })),
        value_czk: data.value_czk,
        remaining_czk: data.value_czk, redeemed_czk: 0, redemptions: [],
        buyer_email: data.buyer_email, buyer_name: data.buyer_name || null,
        status: "vydany", issued_at: new Date().toISOString(),
        expires_at: addMonths(new Date(), VOUCHER_VALID_MONTHS).toISOString(),
        redeemed_order_id: null, redeemed_at: null
      };
      db.vouchers.push(v); demoSave(db);
      return Promise.resolve(v);
    },
    findVoucher: function (code) {
      var db = demoLoad();
      var v = (db.vouchers || []).filter(function (x) { return x.code === String(code || "").trim().toUpperCase(); })[0];
      return Promise.resolve(v || null);
    },
    // Částečné čerpání poukazu (zůstatkový model, schema-14):
    // odečte se jen částka objednávky (amount), zbytek zůstává na
    // stejném kódu na další objednávky až do konce platnosti.
    // Stav 'uplatneny' dostane poukaz až při zůstatku 0. Čerpání se
    // zapíše do v.redemptions – zrušení objednávky podle něj vrátí
    // přesně tu část zpět (adminCancelOrder).
    redeemVoucher: function (code, orderId, amount) {
      var db = demoLoad();
      var v = (db.vouchers || []).filter(function (x) { return x.code === code; })[0];
      if (!v || v.status !== "vydany" || voucherExpired(v)) return Promise.reject(new Error("Poukaz už není platný."));
      var rem = voucherRemaining(v);
      if (rem <= 0) return Promise.reject(new Error("Poukaz už je celý vyčerpaný."));
      var draw = Math.min(amount != null ? amount : rem, rem);
      if (!(draw > 0)) return Promise.reject(new Error("Z poukazu se v této objednávce nic neuplatnilo."));
      var nowIso = new Date().toISOString();
      v.remaining_czk = rem - draw;
      v.redeemed_czk = voucherDrawn(v) + draw;
      v.redemptions = v.redemptions || [];
      v.redemptions.push({ order_id: orderId, amount_czk: draw, created_at: nowIso, released_at: null });
      v.redeemed_order_id = orderId; v.redeemed_at = nowIso;
      v.status = v.remaining_czk <= 0 ? "uplatneny" : "vydany";
      demoSave(db);
      return Promise.resolve(v);
    },
    adminVouchers: function () { var db = demoLoad(); return Promise.resolve((db.vouchers || []).slice().reverse()); },
    // Rozdávací poukaz 200 Kč (ukázkový režim): tištěná dávka se
    // naseeduje z GIVEAWAY_BATCH_CODES (stejné kódy jako na PDF
    // a v schema-7.sql). Uplatnění = připsání kreditu 200 Kč
    // (pohyb 'poukaz_rozdavaci', platnost 12 měsíců od uplatnění).
    // Výsledek se vrací jako { result, amount_czk, credit_expires_at }
    // stejně jako z funkce giveaway_redeem v ostrém režimu, ať UI
    // hlášky píše na jednom místě (redeemGiveaway).
    redeemGiveawayVoucher: function (userId, code) {
      var db = demoLoad();
      if (!db.giveawayVouchers) {
        db.giveawayVouchers = GIVEAWAY_BATCH_CODES.map(function (c) {
          return { id: uid("gv"), code: c, value_czk: GIVEAWAY_CZK, batch: "2026-12", status: "vydany", issued_at: "2026-12-20T00:00:00+01:00", expires_at: GIVEAWAY_EXPIRES_AT, redeemed_by: null, redeemed_at: null };
        });
        demoSave(db);
      }
      var c = normalizeRefCode(code);
      var none = { amount_czk: 0, credit_expires_at: null };
      // Koupený dárkový poukaz (MKF-DAR-…) sem nepatří – zadává se
      // v košíku při objednávce. Napovíme, ať zákazník nebloudí.
      if (c.indexOf("MKF-DAR-") === 0 || (db.vouchers || []).some(function (x) { return x.code === c; })) {
        return Promise.resolve(Object.assign({ result: "darovy" }, none));
      }
      var v = db.giveawayVouchers.filter(function (x) { return x.code === c; })[0];
      if (!v) return Promise.resolve(Object.assign({ result: "nenalezen" }, none));
      if (v.status === "zruseny") return Promise.resolve(Object.assign({ result: "zruseny" }, none));
      if (v.status === "uplatneny") return Promise.resolve(Object.assign({ result: "jiz_pouzit" }, none));
      if (giveawayExpired(v)) return Promise.resolve(Object.assign({ result: "prosly" }, none));
      // Nejvýš jeden rozdávací poukaz na účet.
      if (db.giveawayVouchers.some(function (x) { return x.redeemed_by === userId && x.status === "uplatneny"; })) {
        return Promise.resolve(Object.assign({ result: "jiz_mate" }, none));
      }
      // Souběh startovních bonusů je ZAKÁZANÝ (rozhodnutí Milana
      // 20. 12. 2026, audit A2): nový zákazník dostane jen JEDEN
      // startovní bonus 200 Kč. Kdo už při registraci získal uvítací
      // kredit (záznam 'welcome' v knize kreditů), druhý bonus
      // z rozdávacího poukazu nedostane – nikdy ne 400 Kč celkem.
      // Kód se při tom NESPOTŘEBUJE: zůstává ve stavu 'vydany'
      // a držitel ho může předat někomu jinému.
      if (db.ledger.some(function (e) { return e.user_id === userId && e.reason === "welcome"; })) {
        return Promise.resolve(Object.assign({ result: "bonus_jiz_mate" }, none));
      }
      var now = new Date();
      v.status = "uplatneny"; v.redeemed_by = userId; v.redeemed_at = now.toISOString();
      var exp = addMonths(now, CREDIT_RULES.VALID_MONTHS).toISOString();
      db.ledger.push({ id: uid("l"), user_id: userId, amount: v.value_czk, reason: "poukaz_rozdavaci", created_at: now.toISOString(), expires_at: exp });
      demoSave(db);
      return Promise.resolve({ result: "ok", amount_czk: v.value_czk, credit_expires_at: exp });
    },
    // ---------- Zaměstnanec / řidič (demo): moje zakázky, jízda, fotky ----------
    // Viditelnost polohy je jednosměrná a váže se ke konkrétní zakázce:
    // ping jde zapsat jen k vlastní přiřazené zakázce s aktivní jízdou;
    // polohy tu NIKDO nečte zpět kromě admina (adminLatestPing) a
    // zákazníka dané zakázky přes trackByToken (jen při aktivní jízdě).
    myAssignedOrders: function (userId) {
      var db = demoLoad();
      var orders = db.orders.filter(function (o) { return o.assigned_to === userId; })
        .slice().sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); });
      var ids = {}; orders.forEach(function (o) { ids[o.id] = true; });
      var bookings = db.bookings.filter(function (b) { return ids[b.order_id]; });
      return Promise.resolve({ orders: orders, bookings: bookings });
    },
    employeeConfirmOrder: function (orderId) {
      var db = demoLoad();
      var o = db.orders.filter(function (x) { return x.id === orderId; })[0];
      if (!o || o.assigned_to !== db.session) return Promise.reject(new Error("K této zakázce nemáte přístup."));
      if (o.work_status === "nova") o.work_status = "potvrzena";
      demoSave(db); return Promise.resolve();
    },
    employeeStartRide: function (orderId) {
      var db = demoLoad();
      var o = db.orders.filter(function (x) { return x.id === orderId; })[0];
      if (!o || o.assigned_to !== db.session) return Promise.reject(new Error("K této zakázce nemáte přístup."));
      if (o.work_status === "hotovo") return Promise.reject(new Error("Zakázka už je hotová."));
      // Sdílení je vždy nejvýš pro jednu zakázku řidiče – ostatní se vypnou.
      db.orders.forEach(function (x) {
        if (x.assigned_to === db.session && x.ride_active && x.id !== orderId) { x.ride_active = false; x.ride_ended_at = x.ride_ended_at || new Date().toISOString(); }
      });
      o.ride_active = true; o.ride_started_at = new Date().toISOString(); o.ride_ended_at = null;
      if (o.work_status === "nova") o.work_status = "potvrzena";
      demoSave(db); return Promise.resolve();
    },
    employeeStopRide: function (orderId) {
      var db = demoLoad();
      var o = db.orders.filter(function (x) { return x.id === orderId; })[0];
      if (!o || o.assigned_to !== db.session) return Promise.reject(new Error("K této zakázce nemáte přístup."));
      if (o.ride_active) { o.ride_active = false; o.ride_ended_at = new Date().toISOString(); }
      demoSave(db); return Promise.resolve();
    },
    employeeFinishOrder: function (orderId) {
      var db = demoLoad();
      var o = db.orders.filter(function (x) { return x.id === orderId; })[0];
      if (!o || o.assigned_to !== db.session) return Promise.reject(new Error("K této zakázce nemáte přístup."));
      var pred = (db.orderPhotos || []).filter(function (p) { return p.order_id === orderId && p.kind === "pred"; }).length;
      var po = (db.orderPhotos || []).filter(function (p) { return p.order_id === orderId && p.kind === "po"; }).length;
      if (pred < 2 || po < 2) return Promise.reject(new Error("K dokončení zakázky chybí fotky: potřeba jsou aspoň 2 fotky PŘED zahájením práce a 2 fotky PO dokončení (teď máte před " + pred + " a po " + po + ")."));
      o.work_status = "hotovo";
      if (o.ride_active) { o.ride_active = false; o.ride_ended_at = new Date().toISOString(); }
      demoSave(db); return Promise.resolve();
    },
    employeeAddPing: function (orderId, lat, lng, userId) {
      var db = demoLoad();
      var o = db.orders.filter(function (x) { return x.id === orderId; })[0];
      if (!o || o.assigned_to !== userId || !o.ride_active) return Promise.reject(new Error("Jízda pro tuto zakázku není aktivní."));
      db.pings.push({ id: uid("ping"), employee_id: userId, order_id: orderId, lat: lat, lng: lng, created_at: new Date().toISOString() });
      demoSave(db); return Promise.resolve();
    },
    employeeAddPhoto: function (orderId, kind, dataUrl) {
      var db = demoLoad();
      var o = db.orders.filter(function (x) { return x.id === orderId; })[0];
      if (!o || o.assigned_to !== db.session) return Promise.reject(new Error("K této zakázce nemáte přístup."));
      var rec = { id: uid("photo"), order_id: orderId, uploaded_by: db.session, kind: kind, img: dataUrl, created_at: new Date().toISOString() };
      db.orderPhotos.push(rec); demoSave(db); return Promise.resolve(rec);
    },
    orderPhotos: function (orderId) {
      var db = demoLoad();
      return Promise.resolve((db.orderPhotos || []).filter(function (p) { return p.order_id === orderId; })
        .slice().sort(function (a, b) { return new Date(a.created_at) - new Date(b.created_at); }));
    },
    adminLatestPing: function (orderId) {
      var db = demoLoad();
      var ps = (db.pings || []).filter(function (p) { return p.order_id === orderId; });
      return Promise.resolve(ps.length ? ps[ps.length - 1] : null);
    },
    adminAssignOrder: function (orderId, userId) {
      var db = demoLoad();
      db.orders.forEach(function (o) { if (o.id === orderId) o.assigned_to = userId || null; });
      demoSave(db); return Promise.resolve();
    },
    trackByToken: function (token) {
      var db = demoLoad();
      var o = db.orders.filter(function (x) { return x.tracking_token === String(token || "").trim(); })[0];
      if (!o) return Promise.resolve({ found: false });
      var b = db.bookings.filter(function (x) { return x.order_id === o.id && x.status !== "zrusena"; })[0];
      var out = { found: true, work_status: o.work_status || "nova", ride_active: !!o.ride_active, cancelled: o.payment_status === "zruseno",
        booking_date: b ? b.booking_date : null, arrival_window: b ? windowOf(b) : null };
      // Poloha se vrací JEN při aktivní jízdě – mimo ni nikdy, ani stará.
      if (o.ride_active) {
        var ps = (db.pings || []).filter(function (p) { return p.order_id === o.id; });
        if (ps.length) { var last = ps[ps.length - 1]; out.lat = last.lat; out.lng = last.lng; out.ping_at = last.created_at; }
      }
      return Promise.resolve(out);
    }
  };
  function publicUser(u) {
    return {
      id: u.id, email: u.email, full_name: u.full_name, phone: u.phone, is_admin: !!u.is_admin,
      role: u.role || (u.is_admin ? "admin" : "zakaznik"),
      referral_code: u.referral_code || "",
      address_street: u.address_street || "", address_city: u.address_city || "", address_zip: u.address_zip || ""
    };
  }
  // Role účtu: admin (Milan) / zamestnanec / zakaznik. is_admin má
  // přednost – Milan je vždy admin, i kdyby role v profilu chyběla.
  function roleOf(u) { if (!u) return ""; if (u.is_admin) return "admin"; return u.role || "zakaznik"; }
  function isEmployeeUser(u) { return roleOf(u) === "zamestnanec"; }

  var DB = DEMO ? DemoDB : {
    // Registrace: metadata (jméno, telefon, adresa) převezme trigger
    // handle_new_user (schema-4.sql) – založí profil, vygeneruje kód
    // doporučení a připíše uvítací kredit. Zadaný kód doporučení se tu
    // přeloží přes RPC referrer_by_code a založí se záznam doporučení
    // (status 'pending', source 'kod'; RLS to novému zákazníkovi pro
    // vlastní záznam dovoluje). Neznámý kód registraci nezastaví.
    signUp: function (email, pass, name, phone, address, refCode) {
      var meta = {
        full_name: name, phone: phone,
        address_street: (address && address.street) || "",
        address_city: (address && address.city) || "",
        address_zip: (address && address.zip) || ""
      };
      return sb.auth.signUp({ email: email, password: pass, options: { data: meta } })
        .then(function (r) {
          if (r.error) throw r.error;
          var user = r.data.user;
          var codeIn = normalizeRefCode(refCode);
          if (!user || !codeIn) return { user: user, referral: { status: "none" } };
          return sb.rpc("referrer_by_code", { p_code: codeIn }).then(function (q) {
            var rid = q.data;
            if (!rid || rid === user.id) return { user: user, referral: { status: "unknown" } };
            return sb.from("referrals").insert({ referrer_id: rid, referred_id: user.id, status: "pending", source: "kod" })
              .then(function (ins) { return { user: user, referral: { status: ins.error ? "unknown" : "linked" } }; });
          }).catch(function () { return { user: user, referral: { status: "unknown" } }; });
        });
    },
    findReferrerByCode: function (code) {
      return sb.rpc("referrer_by_code", { p_code: normalizeRefCode(code) })
        .then(function (q) { return q.data ? { id: q.data } : null; })
        .catch(function () { return null; });
    },
    updateProfile: function (userId, data) {
      return sb.from("profiles").update({
        phone: data.phone, address_street: data.street, address_city: data.city, address_zip: data.zip
      }).eq("id", userId).then(function (r) { if (r.error) throw r.error; });
    },
    signIn: function (email, pass) {
      return sb.auth.signInWithPassword({ email: email, password: pass })
        .then(function (r) { if (r.error) throw r.error; return r.data.user; });
    },
    signOut: function () { return sb.auth.signOut(); },
    sessionUser: function () {
      return sb.auth.getUser().then(function (r) {
        if (!r.data.user) return null;
        return sb.from("profiles").select("*").eq("id", r.data.user.id).single()
          .then(function (p) { return p.data || { id: r.data.user.id, email: r.data.user.email, is_admin: false }; });
      });
    },
    myLedger: function (userId) { return sb.from("credit_ledger").select("*").eq("user_id", userId).order("created_at", { ascending: false }).then(function (r) { return r.data || []; }); },
    myReferralCount: function (userId) { return sb.from("referrals").select("id", { count: "exact", head: true }).eq("referrer_id", userId).eq("status", "credited").then(function (r) { return r.count || 0; }); },
    mySteamFreeAvailable: function (userId) {
      function cnt(q) { return q.then(function (r) { return r.count || 0; }); }
      return Promise.all([
        cnt(sb.from("referrals").select("id", { count: "exact", head: true }).eq("referrer_id", userId).eq("status", "credited").eq("steam_free", true)),
        cnt(sb.from("referrals").select("id", { count: "exact", head: true }).eq("referred_id", userId).eq("status", "credited").eq("steam_free", true)),
        cnt(sb.from("orders").select("id", { count: "exact", head: true }).eq("user_id", userId).eq("steam_free_applied", true))
      ]).then(function (rs) { return (rs[0] + rs[1]) > rs[2]; });
    },
    myOrders: function (userId) { return sb.from("orders").select("*").eq("user_id", userId).order("created_at", { ascending: false }).then(function (r) { return r.data || []; }); },
    myBookings: function (userId) { return sb.from("bookings").select("*").eq("user_id", userId).order("booking_date", { ascending: true }).then(function (r) { return r.data || []; }); },
    blockedDates: function () { return sb.from("blocked_dates").select("*").order("date").then(function (r) { return r.data || []; }); },
    // Obsazenost dne: pohled booking_availability (jen datum/čas/délka,
    // žádné osobní údaje) – RLS vlastních rezervací by cizí termíny skryla.
    dayBookings: function (date) { return sb.from("booking_availability").select("*").eq("booking_date", date).then(function (r) { return r.data || []; }); },
    createOrder: function (order, booking) {
      return sb.from("orders").insert(order).select().single().then(function (r) {
        if (r.error) throw r.error;
        var o = r.data;
        if (!booking) return o;
        booking.order_id = o.id;
        return sb.from("bookings").insert(booking).then(function () { return o; });
      });
    },
    // Dárkové poukazy (ostrý režim): tabulka vouchers má RLS „zápis jen
    // serverová role" (schema-6.sql) – kód se proto NIKDY nevydává
    // v prohlížeči. Nákup volá platební funkci (STRIPE_CHECKOUT_
    // ENDPOINT) s tělem { voucher_purchase: { value_czk, buyer_email,
    // buyer_name } }, funkce vrátí { url } platební stránky Stripe
    // a prohlížeč na ni přesměruje. Kód vydá až Stripe webhook po
    // potvrzeném zaplacení; po návratu (?poukaz=ok&session_id=…) si
    // ho stránka vyzvedne GET dotazem na stejný endpoint
    // (fetchVoucherAfterPayment). Z prohlížeče jde jinak jen ověřit
    // kód přes funkci voucher_check.
    buyVoucher: function (data) {
      if (!STRIPE_CHECKOUT_ENDPOINT) return Promise.reject(new Error("Chybí adresa platební funkce (STRIPE_CHECKOUT_ENDPOINT)."));
      return fetch(STRIPE_CHECKOUT_ENDPOINT, {
        method: "POST",
        headers: stripeFnHeaders(),
        body: JSON.stringify({ voucher_purchase: { value_czk: data.value_czk, buyer_email: data.buyer_email, buyer_name: data.buyer_name || null } })
      }).then(function (r) { return r.json(); }).then(function (res) {
        if (res && res.url) { window.location.href = res.url; return { pending: true }; }
        throw new Error((res && res.error) || "Platební brána nevrátila adresu.");
      });
    },
    // Objednávka hosta bez registrace (ostrý režim): zakládá ji
    // serverová funkce service rolí (orders.user_id i bookings.
    // user_id jsou u hosta NULL – schema-9.sql; anon zápis by RLS
    // nepustila). Tělo: { guest_order: {...}, booking: {...} }.
    // Kredit host nemá (funkce ho počítá 0), poukaz funkce ověří
    // serverově (voucher_check) a uplatní. Platba předem → funkce
    // vrátí { url, order_id } a prohlížeč přesměruje na Stripe;
    // platba po práci → funkce vrátí jen { ok, order_id } a web
    // objednávku potvrdí jako přijatou.
    createGuestOrder: function (order, booking) {
      if (!STRIPE_CHECKOUT_ENDPOINT) return Promise.reject(new Error("Chybí adresa platební funkce (STRIPE_CHECKOUT_ENDPOINT)."));
      var payload = {
        guest_order: {
          items: order.items, voucher_code: order.voucher_code || null,
          payment_status: order.payment_status,
          customer_name: order.customer_name, customer_address: order.customer_address,
          customer_phone: order.customer_phone, note: order.note || null,
          floor: order.floor || null, elevator: (order.elevator === true ? true : (order.elevator === false ? false : null)),
        },
        booking: booking ? {
          booking_date: booking.booking_date, booking_time: booking.booking_time,
          arrival_end: booking.arrival_end || null, est_minutes: booking.est_minutes || 150
        } : null
      };
      return fetch(STRIPE_CHECKOUT_ENDPOINT, {
        method: "POST",
        headers: stripeFnHeaders(),
        body: JSON.stringify(payload)
      }).then(function (r) { return r.json(); }).then(function (res) {
        if (res && res.error) throw new Error(res.error);
        if (res && (res.url || res.ok)) return { id: res.order_id, url: res.url || null };
        throw new Error("Platební funkce nevrátila odpověď.");
      });
    },
    findVoucher: function (code) {
      return sb.rpc("voucher_check", { p_code: String(code || "").trim().toUpperCase() }).then(function (r) {
        if (r.error) throw r.error;
        var row = (r.data || [])[0];
        return row ? { code: row.code, value_czk: row.value_czk, remaining_czk: row.remaining_czk, redeemed_czk: Math.max(0, (row.value_czk || 0) - (row.remaining_czk != null ? row.remaining_czk : row.value_czk)), status: row.status, expires_at: row.expires_at } : null;
      });
    },
    // Částečné čerpání poukazu (zůstatkový model, schema-14):
    // databázová funkce voucher_redeem atomicky odečte jen částku
    // objednávky a zbytek nechá na stejném kódu. U předem placených
    // objednávek čerpání místo webu provede Stripe webhook (volání
    // odsud je pak idempotentní – funkce druhé čerpání ke stejné
    // objednávce nepřidá).
    redeemVoucher: function (code, orderId, amount) {
      return sb.rpc("voucher_redeem", { p_code: String(code || "").trim().toUpperCase(), p_amount: amount || 0, p_order_id: orderId }).then(function (r) {
        if (r.error) throw new Error(r.error.message || "Poukaz se nepodařilo uplatnit.");
        return (r.data || [])[0] || null;
      });
    },
    adminVouchers: function () { return sb.from("vouchers").select("*").order("issued_at", { ascending: false }).then(function (r) { return r.data || []; }); },
    // Rozdávací poukaz 200 Kč (ostrý režim): tabulka giveaway_vouchers
    // nemá žádné veřejné politiky – uplatnění běží přes funkci
    // giveaway_redeem (schema-7.sql, security definer), která sama
    // zkontroluje stav poukazu, expiraci i jeden poukaz na účet
    // a kredit připíše přímo v databázi. Koupený dárkový poukaz
    // (MKF-DAR-…) se pozná už tady a zákazník dostane nápovědu,
    // že patří do košíku, ne do profilu.
    redeemGiveawayVoucher: function (userId, code) {
      var c = normalizeRefCode(code);
      if (c.indexOf("MKF-DAR-") === 0) return Promise.resolve({ result: "darovy", amount_czk: 0, credit_expires_at: null });
      return sb.rpc("giveaway_redeem", { p_code: c }).then(function (r) {
        if (r.error) throw r.error;
        var row = (r.data || [])[0];
        return row
          ? { result: row.result, amount_czk: row.amount_czk, credit_expires_at: row.credit_expires_at }
          : { result: "nenalezen", amount_czk: 0, credit_expires_at: null };
      });
    },
    adminProfiles: function () { return sb.from("profiles").select("*").order("full_name").then(function (r) { return r.data || []; }); },
    adminAllLedger: function () { return sb.from("credit_ledger").select("*").then(function (r) { return r.data || []; }); },
    adminRecent: function () {
      return Promise.all([
        sb.from("orders").select("*").order("created_at", { ascending: false }).limit(10).then(function (r) { return r.data || []; }),
        sb.from("bookings").select("*").order("booking_date", { ascending: false }).limit(10).then(function (r) { return r.data || []; })
      ]).then(function (x) { return { orders: x[0], bookings: x[1] }; });
    },
    // Pravidlo jedné recenze (Milan 20. 12. 2026): ověřená recenze
    // z dřívějška = záznam doporučení, kde je tenhle zákazník
    // doporučující a recenze je potvrzená (review_confirmed) –
    // screenshot recenze se v ostrém režimu váže právě k těmto
    // záznamům (review_proof_path) a jeho ověření = review_confirmed.
    referrerHasVerifiedReview: function (userId) {
      return sb.from("referrals").select("id").eq("referrer_id", userId).eq("review_confirmed", true).limit(1)
        .then(function (r) { return (r.data || []).length > 0; });
    },
    adminConfirmReferral: function (referrerId, referredId) {
      var exp = addMonths(new Date(), CREDIT_RULES.VALID_MONTHS).toISOString();
      var now = new Date().toISOString();
      var creditBoth = function (ref) {
        var rows = [referrerId, referredId].map(function (u) { return { user_id: u, amount: CREDIT_RULES.REWARD_CZK, reason: "doporuceni", referral_id: ref.id, expires_at: exp }; });
        return sb.from("credit_ledger").insert(rows).then(function () { return ref; });
      };
      // Pojistka proti dvojímu připsání (audit A1): když už pro tuto
      // dvojici existuje připsaná odměna ('credited'), druhé potvrzení
      // se odmítne – stejně jako v ukázkovém režimu.
      return sb.from("referrals").select("id").eq("referrer_id", referrerId).eq("referred_id", referredId).eq("status", "credited").limit(1)
        .then(function (q) {
          if ((q.data || []).length) throw new Error("Odměna za doporučení mezi těmito zákazníky už byla připsána – podruhé ji připsat nejde.");
          // Záznam z registrace přes kód (status 'pending') se jen
          // potvrdí, jinak se založí nový – stejně jako v ukázkovém
          // režimu.
          return sb.from("referrals").select("*").eq("referrer_id", referrerId).eq("referred_id", referredId).eq("status", "pending")
        .order("created_at", { ascending: true }).limit(1)
        .then(function (q) {
          var pending = (q.data || [])[0];
          if (pending) {
            return sb.from("referrals").update({ review_confirmed: true, first_cleaning_done: true, steam_free: true, status: "credited", credited_at: now }).eq("id", pending.id).select().single()
              .then(function (r) { if (r.error) throw r.error; return creditBoth(r.data); });
          }
          return sb.from("referrals").insert({ referrer_id: referrerId, referred_id: referredId, review_confirmed: true, first_cleaning_done: true, steam_free: true, status: "credited", source: "admin", credited_at: now }).select().single()
            .then(function (r) { if (r.error) throw r.error; return creditBoth(r.data); });
        });
        });
    },
    adminAddBlocked: function (date, note) { return sb.from("blocked_dates").upsert({ date: date, note: note || "" }).then(function (r) { if (r.error) throw r.error; }); },
    adminRemoveBlocked: function (date) { return sb.from("blocked_dates").delete().eq("date", date).then(function (r) { if (r.error) throw r.error; }); },
    // Screenshot recenze (schema-2.sql): soubor jde do soukromého bucketu
    // 'review-proofs' do složky zákazníka; cesta se zapíše do
    // referrals.review_proof_path u jeho nejnovějšího doporučení (RLS +
    // trigger v DB hlídají, že zákazník smí měnit jen tenhle sloupec).
    uploadReviewProof: function (userId, file) {
      var ext = (file && file.name && file.name.indexOf(".") !== -1) ? file.name.split(".").pop().toLowerCase() : "jpg";
      var path = userId + "/recenze-" + new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14) + "." + ext;
      return sb.storage.from("review-proofs").upload(path, file, { upsert: true }).then(function (r) {
        if (r.error) throw r.error;
        return sb.from("referrals").select("id").eq("referrer_id", userId).order("created_at", { ascending: false }).limit(1)
          .then(function (q) {
            var ref = (q.data || [])[0];
            if (!ref) return { path: path, status: "ceka" }; // doporučení zatím neexistuje – soubor je v bucketu, Milan ho uvidí po spárování
            return sb.from("referrals").update({ review_proof_path: path }).eq("id", ref.id)
              .then(function () { return { path: path, status: "ceka" }; });
          });
      });
    },
    myReviewProof: function (userId) {
      return sb.from("referrals").select("review_proof_path, review_confirmed, created_at")
        .eq("referrer_id", userId).not("review_proof_path", "is", null)
        .order("created_at", { ascending: false }).limit(1)
        .then(function (r) {
          var row = (r.data || [])[0];
          if (!row) return null;
          return sb.storage.from("review-proofs").createSignedUrl(row.review_proof_path, 3600)
            .then(function (s) { return { img: (s.data && s.data.signedUrl) || "", status: row.review_confirmed ? "overeno" : "ceka", created_at: row.created_at }; });
        });
    },
    adminReviewProofs: function () {
      return sb.from("referrals").select("referrer_id, review_proof_path, review_confirmed, created_at")
        .not("review_proof_path", "is", null).order("created_at", { ascending: false })
        .then(function (r) {
          var rows = r.data || [];
          return Promise.all(rows.map(function (row) {
            return sb.storage.from("review-proofs").createSignedUrl(row.review_proof_path, 3600)
              .then(function (s) { return { user_id: row.referrer_id, img: (s.data && s.data.signedUrl) || "", status: row.review_confirmed ? "overeno" : "ceka", created_at: row.created_at }; })
              .catch(function () { return { user_id: row.referrer_id, img: "", status: row.review_confirmed ? "overeno" : "ceka", created_at: row.created_at }; });
          }));
        });
    },
    adminSetSteamFree: function (orderId, value) {
      return sb.from("orders").update({ steam_free_applied: !!value }).eq("id", orderId)
        .then(function (r) { if (r.error) throw r.error; });
    },
    // Označit objednávku „po práci" jako zaplacenou (audit A5): stav
    // se přepne na 'zaplaceno' a teprve v tu chvíli se odečte
    // uplatněný kredit (zápis 'uplatneni' do credit_ledger – admin na
    // něj má RLS právo; zákazník sám psát nesmí). U předem placených
    // objednávek odečet dělá Stripe webhook, tady se neřeší.
    // Idempotentní: existující odečet se podruhé nezaloží.
    adminMarkOrderPaid: function (orderId) {
      return sb.from("orders").select("*").eq("id", orderId).single().then(function (r) {
        if (r.error) throw r.error;
        var o = r.data;
        if (o.payment_status === "zaplaceno") return o;
        if (o.payment_status !== "po_praci") throw new Error("Jako zaplacenou jde označit jen objednávku s platbou po dokončení práce.");
        return sb.from("orders").update({ payment_status: "zaplaceno" }).eq("id", orderId).then(function (u) {
          if (u.error) throw u.error;
          o.payment_status = "zaplaceno";
          if (!(o.credit_used_czk > 0) || !o.user_id) return o;
          return sb.from("credit_ledger").select("id").eq("order_id", orderId).eq("reason", "uplatneni").then(function (q) {
            if ((q.data || []).length) return o;
            return sb.from("credit_ledger").insert({ user_id: o.user_id, amount: -o.credit_used_czk, reason: "uplatneni", order_id: o.id, expires_at: null })
              .then(function (ins) { if (ins.error) throw ins.error; return o; });
          });
        });
      });
    },
    // Zrušit objednávku (audit A4, jen admin): uplatněný kredit se
    // vrátí kladným pohybem 'oprava' (jen když byl skutečně odečtený
    // – u nezaplacené „po práci" odečtený nebyl), čerpání dárkového
    // poukazu se uvolní zpět na kód přes funkci voucher_release
    // (schema-14; i částečné čerpání), rezervace se zruší a
    // objednávka se označí 'zruseno'. Refund předem zaplacené částky
    // přes Stripe řeší serverová část.
    adminCancelOrder: function (orderId) {
      return sb.from("orders").select("*").eq("id", orderId).single().then(function (r) {
        if (r.error) throw r.error;
        var o = r.data;
        if (o.payment_status === "zruseno") throw new Error("Objednávka už je zrušená.");
        var chain = Promise.resolve();
        if (o.credit_used_czk > 0 && o.user_id) {
          chain = sb.from("credit_ledger").select("id, amount, reason").eq("order_id", orderId).then(function (q) {
            var rows = q.data || [];
            var deducted = rows.some(function (e) { return e.reason === "uplatneni" && e.amount < 0; });
            var returned = rows.some(function (e) { return e.reason === "oprava" && e.amount > 0; });
            if (!deducted || returned) return null;
            return sb.from("credit_ledger").insert({ user_id: o.user_id, amount: o.credit_used_czk, reason: "oprava", order_id: o.id, expires_at: addMonths(new Date(), CREDIT_RULES.VALID_MONTHS).toISOString() })
              .then(function (ins) { if (ins.error) throw ins.error; return null; });
          });
        }
        return chain.then(function () {
          // Uvolnění čerpání poukazu (i částečného) řeší databázová
          // funkce voucher_release (schema-14) – vrátí poukazu přesně
          // částky, které si tahle objednávka vzala. Tabulka vouchers
          // nemá pro prohlížeč zápisové RLS politiky, přímý update by
          // se tiše neprovedl.
          var v = o.voucher_code
            ? sb.rpc("voucher_release", { p_order_id: o.id }).then(function () { return null; }, function () { return null; })
            : Promise.resolve(null);
          return v;
        }).then(function () {
          return sb.from("bookings").update({ status: "zrusena" }).eq("order_id", orderId);
        }).then(function () {
          return sb.from("orders").update({ payment_status: "zruseno" }).eq("id", orderId)
            .then(function (u) { if (u.error) throw u.error; o.payment_status = "zruseno"; return o; });
        });
      });
    },
    // Příplatky na místě: sloupec orders.extras (jsonb, schema-8.sql).
    adminAddExtra: function (orderId, desc, amount) {
      return sb.from("orders").select("extras").eq("id", orderId).single().then(function (r) {
        if (r.error) throw r.error;
        var extras = (r.data && r.data.extras) || [];
        extras.push({ id: uid("x"), desc: desc, amount_czk: amount });
        return sb.from("orders").update({ extras: extras }).eq("id", orderId).then(function (u) { if (u.error) throw u.error; });
      });
    },
    adminRemoveExtra: function (orderId, extraId) {
      return sb.from("orders").select("extras").eq("id", orderId).single().then(function (r) {
        if (r.error) throw r.error;
        var extras = ((r.data && r.data.extras) || []).filter(function (x) { return x.id !== extraId; });
        return sb.from("orders").update({ extras: extras }).eq("id", orderId).then(function (u) { if (u.error) throw u.error; });
      });
    },
    adminInvoices: function () { return sb.from("invoices").select("*").order("issued_at", { ascending: false }).then(function (r) { return r.data || []; }); },
    // Číslo faktury přidělí databázová funkce next_invoice_number()
    // (schema-8.sql) – atomicky z čítače, takže se řada nepotká
    // s fakturami vystavenými ručně. VS = číslo faktury.
    // Předem placená objednávka → druh „uhrazena" (bez příplatků,
    // označená jako zaplacená kartou); platba po práci → „uplna"
    // (objednávka + příplatky v jedné faktuře).
    adminCreateInvoice: function (orderId) {
      return sb.from("invoices").select("*").eq("order_id", orderId).neq("kind", "priplatky").then(function (ex) {
        if (ex.data && ex.data.length) return ex.data[0];
        return sb.from("orders").select("*").eq("id", orderId).single().then(function (r) {
          if (r.error) throw r.error;
          var o = r.data;
          var prepaid = isPrepaidOrder(o);
          return sb.rpc("next_invoice_number").then(function (n) {
            if (n.error) throw n.error;
            var number = String(n.data);
            var issued = new Date();
            var inv = {
              number: number, order_id: o.id, user_id: o.user_id || null,
              kind: prepaid ? "uhrazena" : "uplna",
              customer_name: o.customer_name || "", customer_email: o.customer_email || "",
              lines: prepaid ? buildInvoiceLines(o, false) : buildInvoiceLines(o, true),
              total_czk: prepaid ? orderDueCzk(o) : orderFinalCzk(o),
              paid_at: prepaid ? issued.toISOString() : null, paid_via: prepaid ? "kartou" : null,
              issued_at: issued.toISOString(), due_at: addDays(issued, 14).toISOString(),
              pdf_path: "faktury/faktura-" + number + ".pdf", sent_at: null, sent_to: null
            };
            return sb.from("invoices").insert(inv).select().single().then(function (ins) { if (ins.error) throw ins.error; return ins.data; });
          });
        });
      });
    },
    // Samostatná faktura jen na příplatky (jen předem placené
    // objednávky) – vlastní číslo ze stejné řady, jen řádky příplatků.
    adminCreateExtrasInvoice: function (orderId) {
      return sb.from("invoices").select("*").eq("order_id", orderId).eq("kind", "priplatky").then(function (ex) {
        if (ex.data && ex.data.length) return ex.data[0];
        return sb.from("orders").select("*").eq("id", orderId).single().then(function (r) {
          if (r.error) throw r.error;
          var o = r.data;
          if (!isPrepaidOrder(o)) throw new Error("Příplatky se fakturují zvlášť jen u předem placených objednávek");
          if (!orderExtrasTotal(o)) throw new Error("Objednávka nemá žádné příplatky");
          return sb.rpc("next_invoice_number").then(function (n) {
            if (n.error) throw n.error;
            var number = String(n.data);
            var issued = new Date();
            var inv = {
              number: number, order_id: o.id, user_id: o.user_id || null, kind: "priplatky",
              customer_name: o.customer_name || "", customer_email: o.customer_email || "",
              lines: buildExtrasLines(o), total_czk: orderExtrasTotal(o),
              paid_at: null, paid_via: null,
              issued_at: issued.toISOString(), due_at: addDays(issued, 14).toISOString(),
              pdf_path: "faktury/faktura-" + number + ".pdf", sent_at: null, sent_to: null
            };
            return sb.from("invoices").insert(inv).select().single().then(function (ins) { if (ins.error) throw ins.error; return ins.data; });
          });
        });
      });
    },
    // Odeslání PDF e-mailem z mkfresh.brno@gmail.com = serverová
    // funkce (integrační bod, fáze 2); tady se zaznamená odeslání.
    adminSendInvoice: function (invoiceId) {
      return sb.from("invoices").select("*").eq("id", invoiceId).single().then(function (r) {
        if (r.error) throw r.error;
        var inv = r.data;
        return sendInvoiceEmail(inv).then(function () {
          return sb.from("invoices").update({ sent_at: new Date().toISOString(), sent_to: inv.customer_email }).eq("id", invoiceId)
            .then(function (u) { if (u.error) throw u.error; inv.sent_at = new Date().toISOString(); inv.sent_to = inv.customer_email; return inv; });
        });
      });
    },
    // Nedokončené košíky (tabulka carts, schema-3.sql): jeden řádek na
    // zákazníka (user_id), u hosta na jeho e-mail. reminder_sent_at se
    // při změnách košíku NEPŘEPISUJE – připomínka se posílá jen jednou.
    saveCart: function (cart) {
      if (!cart.items || !cart.items.length) return DB.clearCart(cart.user_id, cart.email);
      var find = cart.user_id
        ? sb.from("carts").select("id, reminder_sent_at").eq("user_id", cart.user_id)
        : sb.from("carts").select("id, reminder_sent_at").is("user_id", null).ilike("email", cart.email || "");
      return find.then(function (r) {
        var ex = (r.data || [])[0];
        var row = { user_id: cart.user_id || null, email: cart.email || "", items: cart.items, total_czk: cart.total_czk || 0, updated_at: new Date().toISOString() };
        var done = ex
          ? sb.from("carts").update(row).eq("id", ex.id).then(function (u) { if (u.error) throw u.error; return row; })
          : sb.from("carts").insert(row).then(function (u) { if (u.error) throw u.error; return row; });
        // Host se stejným e-mailem, který se mezitím přihlásil, nemá mít
        // druhý (hostovský) řádek – ať připomínka nepřijde dvakrát.
        if (cart.user_id) {
          return done.then(function (out) {
            return sb.from("carts").delete().is("user_id", null).ilike("email", cart.email || "").then(function () { return out; });
          });
        }
        return done;
      });
    },
    clearCart: function (userId, email) {
      var q = userId
        ? sb.from("carts").delete().eq("user_id", userId)
        : sb.from("carts").delete().is("user_id", null).ilike("email", email || "");
      return q.then(function (r) { if (r.error) throw r.error; });
    },
    adminCarts: function () { return sb.from("carts").select("*").order("updated_at", { ascending: false }).then(function (r) { return r.data || []; }); },
    // ---------- Zaměstnanec / řidič (ostrý režim, schema-12) ----------
    // Stav práce a jízdy se mění jen přes RPC funkce (SECURITY
    // DEFINER) – řidič tak nemůže sáhnout na cenu ani jiné sloupce.
    // Pingy zapisuje přímo do location_pings (RLS pustí jen vlastní
    // přiřazenou zakázku s aktivní jízdou). Polohy řidič nečte vůbec.
    myAssignedOrders: function (userId) {
      return Promise.all([
        sb.from("orders").select("*").eq("assigned_to", userId).order("created_at", { ascending: false }).then(function (r) { return r.data || []; }),
        sb.from("bookings").select("*").order("booking_date", { ascending: true }).then(function (r) { return r.data || []; })
      ]).then(function (x) {
        var ids = {}; x[0].forEach(function (o) { ids[o.id] = true; });
        return { orders: x[0], bookings: x[1].filter(function (b) { return ids[b.order_id]; }) };
      });
    },
    employeeConfirmOrder: function (orderId) { return sb.rpc("employee_confirm_order", { p_order_id: orderId }).then(function (r) { if (r.error) throw r.error; }); },
    employeeStartRide: function (orderId) { return sb.rpc("employee_start_ride", { p_order_id: orderId }).then(function (r) { if (r.error) throw r.error; }); },
    employeeStopRide: function (orderId) { return sb.rpc("employee_stop_ride", { p_order_id: orderId }).then(function (r) { if (r.error) throw r.error; }); },
    employeeFinishOrder: function (orderId) { return sb.rpc("employee_finish_order", { p_order_id: orderId }).then(function (r) { if (r.error) throw r.error; }); },
    employeeAddPing: function (orderId, lat, lng, userId) {
      return sb.from("location_pings").insert({ employee_id: userId, order_id: orderId, lat: lat, lng: lng })
        .then(function (r) { if (r.error) throw r.error; });
    },
    employeeAddPhoto: function (orderId, kind, file) {
      return sb.auth.getUser().then(function (u) {
        var path = orderId + "/" + uid("photo") + "-" + kind + ".jpg";
        return sb.storage.from("order-photos").upload(path, file, { upsert: false }).then(function (r) {
          if (r.error) throw r.error;
          return sb.from("order_photos").insert({ order_id: orderId, uploaded_by: u.data.user.id, kind: kind, storage_path: path })
            .then(function (ins) { if (ins.error) throw ins.error; });
        });
      });
    },
    orderPhotos: function (orderId) {
      return sb.from("order_photos").select("*").eq("order_id", orderId).order("created_at", { ascending: true }).then(function (r) {
        var rows = r.data || [];
        return Promise.all(rows.map(function (row) {
          return sb.storage.from("order-photos").createSignedUrl(row.storage_path, 3600)
            .then(function (s) { return { id: row.id, order_id: row.order_id, kind: row.kind, img: (s.data && s.data.signedUrl) || "", created_at: row.created_at }; })
            .catch(function () { return { id: row.id, order_id: row.order_id, kind: row.kind, img: "", created_at: row.created_at }; });
        }));
      });
    },
    adminLatestPing: function (orderId) {
      return sb.from("location_pings").select("*").eq("order_id", orderId).order("created_at", { ascending: false }).limit(1)
        .then(function (r) { return (r.data && r.data[0]) || null; });
    },
    adminAssignOrder: function (orderId, userId) {
      return sb.from("orders").update({ assigned_to: userId || null }).eq("id", orderId).then(function (r) { if (r.error) throw r.error; });
    },
    // Jediná veřejná cesta k poloze: RPC track_order(token) – vrací
    // poslední polohu jen při aktivní jízdě dané zakázky.
    trackByToken: function (token) {
      return sb.rpc("track_order", { p_token: String(token || "").trim() }).then(function (r) { return r.data || { found: false }; });
    }
  };

  // =====================================================================
  // Stav a vykreslování
  // =====================================================================
  var state = { user: null, ledger: [], balance: 0, blocked: [], profiles: [], dayBookings: [], steamFreeBlocked: false };

  // ---------- Dárkové poukazy (prodej na webu – Milan 20. 12. 2026) --
  // Tři poukazy ze stávající nabídky webu, platnost 12 měsíců. Koupit
  // může kdokoli i bez registrace (je to dárek); platí se vždy předem
  // kartou přes stejný integrační bod Stripe Checkout jako objednávky.
  // Poukaz je předplacená částka, NE kredit: na jeho nákup kredit
  // použít nejde a při uplatnění pro něj neplatí pravidla kreditu
  // (žádný strop 50 %, žádná podlaha čištění – jen součet ≥ 0).
  // Poukazy jsou UNIVERZÁLNÍ hodnotové (Milan 20. 12. 2026): žádný
  // poukaz na konkrétní službu ani samostatné dopravní poukazy –
  // poukaz má jen hodnotu a použít jde na cokoli z nabídky (všechny
  // služby i dopravu mimo Brno).
  var VOUCHER_VALUES = [500, 1000, 1500, 2000, 3000];
  var VOUCHER_VALID_MONTHS = 12;
  // Poukaz zadaný v košíku: { code, value_czk, expires_at }.
  var appliedVoucher = null;
  var selectedVoucherValue = 1500;
  function voucherExpired(v) { return !!(v && v.expires_at && new Date(v.expires_at).getTime() < Date.now()); }
  // Zůstatková hodnota poukazu (Milan 20. 12. 2026, schema-14):
  // poukaz se smí čerpat po částech – nevyužitý zbytek zůstává na
  // stejném kódu až do konce platnosti. Starší záznamy bez sloupce
  // remaining_czk se berou podle stavu: 'uplatneny' = 0, jinak plná
  // hodnota.
  function voucherRemaining(v) {
    if (!v) return 0;
    if (v.remaining_czk != null) return Math.max(0, v.remaining_czk);
    return v.status === "uplatneny" ? 0 : (v.value_czk || 0);
  }
  function voucherDrawn(v) {
    if (!v) return 0;
    if (v.redeemed_czk != null) return Math.max(0, v.redeemed_czk);
    return Math.max(0, (v.value_czk || 0) - voucherRemaining(v));
  }
  // Uvolnění čerpání poukazu při zrušení objednávky (ukázkový
  // režim): poukazu se vrátí přesně částky, které si zrušená
  // objednávka vzala – i když čerpala jen část poukazu. Odkaz na
  // poslední použití (redeemed_order_id) se přepočítá ze zbývajících
  // neuvolněných čerpání. V ostrém režimu totéž dělá databázová
  // funkce voucher_release (schema-14).
  function releaseVoucherDraw(db, v, o) {
    var nowIso = new Date().toISOString();
    var released = 0;
    (v.redemptions || []).forEach(function (r) {
      if (r.order_id === o.id && !r.released_at) { r.released_at = nowIso; released += r.amount_czk; }
    });
    if (released <= 0) {
      // Starší záznam bez seznamu čerpání: uvolní se částka
      // z objednávky, pokud je poukaz svázaný právě s ní.
      if (v.redeemed_order_id === o.id && o.voucher_czk > 0) released = Math.min(o.voucher_czk, voucherDrawn(v));
      else return;
    }
    v.remaining_czk = voucherRemaining(v) + released;
    v.redeemed_czk = Math.max(0, voucherDrawn(v) - released);
    if (v.status === "uplatneny" && v.remaining_czk > 0) v.status = "vydany";
    var last = null;
    (v.redemptions || []).forEach(function (r) { if (!r.released_at) last = r; });
    v.redeemed_order_id = last ? last.order_id : null;
    v.redeemed_at = last ? last.created_at : null;
  }
  function genVoucherCode(existing) {
    var chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789", code = "", tries = 0, i;
    do {
      code = "MKF-DAR-";
      for (i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
      tries++;
    } while (existing && existing.indexOf(code) !== -1 && tries < 60);
    return code;
  }

  function cartItems() {
    var items = [];
    document.querySelectorAll(".calc-row").forEach(function (row) {
      var qty = parseInt(row.querySelector(".calc-qty").textContent, 10) || 0;
      var price = parseInt(row.dataset.price, 10) || 0;
      // Kategorie = panel kalkulačky (data-cpanel), do kterého řádek
      // patří; podle ní se pozná, jestli jde o službu čištěnou
      // tepovačem (způsobilá pro kredit), nebo ne.
      var panel = row.closest ? row.closest(".calc-panel") : null;
      var cat = panel ? (panel.dataset.cpanel || "") : "";
      if (qty > 0) items.push({ name: row.dataset.name, qty: qty, unit_price_czk: price, total_czk: qty * price, cat: cat });
    });
    return items;
  }
  function cartTotals() {
    var items = cartItems();
    var raw = items.reduce(function (s, i) { return s + i.total_czk; }, 0);
    var total = raw > 0 ? Math.max(raw, 1000) : 0; // minimální výjezd 1 000 Kč (jako kalkulačka)
    // Kredit má jen přihlášený zákazník – hostovi se kredit nikdy
    // neodečítá (creditMax = 0). Uvítací kredit se chová jako běžný.
    // Maximum kreditu počítá maxCreditForOrder(): nejvýš 50 % jen ze
    // ZPŮSOBILÝCH položek (služby čištěné tepovačem) a zároveň nejvýš
    // tolik, aby za samotné čištění tepovačem zůstalo zaplaceno
    // aspoň 1 000 Kč (podlaha čištění tepovačem) – z toho samo plyne
    // i práh: když jsou způsobilé položky za 1 000 Kč a méně, vyjde
    // maximum 0. Práh i podlaha se hodnotí ze ZPŮSOBILÉHO mezisoučtu
    // (`eligible`), ne z celkové ceny zakázky (Milanova korekce
    // 20. 12. 2026); dopočet minimálního výjezdu u `total` zůstává.
    var eligible = eligibleSubtotal(items);
    var eligibleOverMin = eligible > CREDIT_RULES.MIN_ORDER_CZK;
    var creditMax = state.user ? maxCreditForOrder(state.balance, eligible) : 0;
    // Který strop maximum určil – kvůli vysvětlení zákazníkovi:
    // podlaha čištění tepovačem je rozhodující, když je nižší než
    // strop ze způsobilých služeb i než zůstatek zákazníka.
    var shareCap = Math.floor(eligible * CREDIT_RULES.MAX_SHARE);
    var floorCap = eligible - CREDIT_RULES.MIN_ORDER_CZK;
    var floorCapped = !!state.user && eligibleOverMin && floorCap < shareCap && floorCap <= state.balance;
    var credit = 0;
    var chk = $("useCredit"), amt = $("creditAmount");
    if (state.user && chk && chk.checked) {
      credit = parseInt(amt && amt.value, 10) || 0;
      credit = Math.max(0, Math.min(credit, creditMax));
    }
    // Dárkový poukaz NENÍ kredit (Milan 20. 12. 2026): je to předem
    // zaplacená částka. Počítá se až PO kreditu (kredit podle pravidel
    // ze způsobilých služeb) a kryje zbytek doplatku – pro poukaz
    // neplatí strop 50 % ani podlaha čištění, jen součet nikdy
    // neklesne pod 0 Kč. Poukaz má ZŮSTATEK (schema-14): čerpá se jen
    // tolik, kolik objednávka potřebuje, a nevyužitý zbytek zůstává
    // na stejném kódu na další objednávky.
    var voucherCzk = 0;
    if (appliedVoucher && total > 0) voucherCzk = Math.min(voucherRemaining(appliedVoucher), total - credit);
    return { items: items, raw: raw, total: total, eligible: eligible, eligibleOverMin: eligibleOverMin, creditMax: creditMax, floorCapped: floorCapped, credit: credit, voucher: appliedVoucher, voucherCzk: voucherCzk, due: total - credit - voucherCzk };
  }

  // Ukazatel košíku v hlavičce: celková cena za čištění PŘED odečtením
  // kreditu – stejné číslo jako řádek „Celkem za čištění" v souhrnu
  // košíku. Přepočítává se uvnitř renderCart(), tedy při každé změně
  // kalkulačky; logika součtů se tu neduplikuje, bere se z cartTotals().
  function renderCartIndicator() {
    var ind = $("cartIndicator"); if (!ind) return;
    var t = cartTotals();
    var price = $("cartIndicatorPrice");
    if (price) price.textContent = fmt(t.total);
    ind.classList.toggle("empty", t.total === 0);
    ind.setAttribute("aria-label", "Košík – celkem za čištění: " + fmt(t.total));
  }

  // ---------- Ukládání košíku (zavření nic nemaže) ----------
  // Košík se průběžně ukládá: (1) do prohlížeče (localStorage), aby
  // položky přežily zavření panelu i obnovení stránky, a (2) do databáze
  // (DB.saveCart), když známe e-mail (přihlášený zákazník, nebo host,
  // který e-mail zadal v panelu košíku) – z databáze pak po 24 hodinách
  // nečinnosti vychází připomínkový e-mail. Položky zmizí jedině
  // odebráním v kalkulačce/panelu, nebo dokončením objednávky.
  var CART_LS_KEY = "mkfresh_cart_v1";
  var cartSig = null;       // podpis poslední uložené podoby košíku
  var cartClosedSig = null; // podpis právě objednaného košíku (znovu se neukládá)
  function cartEmailValue() {
    if (state.user && state.user.email) return state.user.email;
    var inp = $("cartEmail");
    return inp ? inp.value.trim() : "";
  }
  function persistCart() {
    var t = cartTotals();
    var email = cartEmailValue();
    var sig = JSON.stringify(t.items) + "|" + email;
    if (sig === cartSig || sig === cartClosedSig) return;
    cartSig = sig;
    try { localStorage.setItem(CART_LS_KEY, JSON.stringify({ items: t.items, email: email, updated_at: new Date().toISOString() })); } catch (e) {}
    if (!email) return; // bez e-mailu není koho připomínat – stačí uložení v prohlížeči
    if (t.items.length) DB.saveCart({ user_id: state.user ? state.user.id : null, email: email, items: t.items, total_czk: t.total }).catch(function () {});
    else DB.clearCart(state.user ? state.user.id : null, email).catch(function () {});
  }
  // Obnovení košíku po načtení/obnovení stránky: množství se vrátí
  // z uloženého záznamu. Samotné obnovení NENÍ aktivita – uložený čas
  // poslední změny (updated_at) se tím neposouvá, jinak by lhůta
  // 24 hodin na připomínku nikdy neuběhla.
  function restoreCart() {
    var rec = null;
    try { rec = JSON.parse(localStorage.getItem(CART_LS_KEY) || "null"); } catch (e) {}
    if (!rec || !rec.items || !rec.items.length) return;
    rec.items.forEach(function (it) {
      document.querySelectorAll(".calc-row").forEach(function (row) {
        if (row.dataset.name === it.name) row.querySelector(".calc-qty").textContent = Math.max(0, Math.min(20, it.qty || 0));
      });
    });
    var inp = $("cartEmail");
    if (inp && rec.email && !inp.value) inp.value = rec.email;
    // Podpis srovnám na obnovenou podobu, ať persistCart po obnovení
    // neuloží košík znovu s čerstvým časem.
    cartSig = JSON.stringify(cartItems()) + "|" + cartEmailValue();
    if (typeof window.updateCalc === "function") window.updateCalc(); else renderCart();
  }
  window.MKCartRestore = restoreCart; // pomůcka pro automatický test ukázkového režimu

  // ---------- Panel košíku (z ukazatele v hlavičce) ----------
  function setCalcQty(name, qty) {
    document.querySelectorAll(".calc-row").forEach(function (row) {
      if (row.dataset.name === name) row.querySelector(".calc-qty").textContent = Math.max(0, Math.min(20, qty));
    });
    if (typeof window.updateCalc === "function") window.updateCalc(); else renderCart();
    renderCartModal();
  }
  var STEAM_PAID_ITEM = "Parní dezinfekce";
  function changeCalcQty(name, delta) {
    if (delta > 0 && name === STEAM_PAID_ITEM && state.steamFreeBlocked) return;
    var cur = 0;
    document.querySelectorAll(".calc-row").forEach(function (row) {
      if (row.dataset.name === name) cur = parseInt(row.querySelector(".calc-qty").textContent, 10) || 0;
    });
    setCalcQty(name, cur + delta);
  }
  // Krátké poznámky ke kreditu podle složení objednávky (kredit platí
  // jen na služby čištěné tepovačem – Milan 20. 12. 2026). Prázdný
  // řetězec = poznámka není potřeba (vše způsobilé, nebo prázdný košík).
  var CREDIT_TEPOVAC_NOTE = "Kredit se počítá jen ze služeb čištěných tepovačem (sedačky, čalounění, kusové koberce a matrace).";
  var CREDIT_TEPOVAC_NONE = "Na služby v této objednávce kredit uplatnit nejde — kredit platí jen na čištění tepovačem (sedačky, čalounění, kusové koberce a matrace).";
  // Práh čištění tepovačem: když je způsobilá část objednávky
  // (čištění tepovačem) do 1 000 Kč včetně, kredit nejde uplatnit
  // vůbec – bez ohledu na celkovou cenu zakázky.
  var CREDIT_MIN_ORDER_NOTE = "Kredit jde uplatnit na čištění tepovačem nad 1 000 Kč.";
  function creditScopeNote(t) {
    if (!t || !t.items || !t.items.length) return "";
    if (t.eligible === 0) return CREDIT_TEPOVAC_NONE;
    if (!t.eligibleOverMin) return CREDIT_MIN_ORDER_NOTE;
    if (t.eligible < t.raw) return CREDIT_TEPOVAC_NOTE;
    return "";
  }

  // Přehledný rozpis výpočtu kreditu v souhrnu košíku i objednávky
  // (Milan 20. 12. 2026): zákazník musí vidět, JAK se kredit počítá –
  // žádné skryté odečty. Ukazuje se přihlášenému zákazníkovi
  // s neprázdným košíkem, když kredit u objednávky vůbec přichází
  // v úvahu; když uplatnit nejde, důvod říká text u volby kreditu
  // a poznámka pod souhrnem (creditScopeNote). Řádek s konečným
  // doplatkem vykresluje volající (má vlastní popisek podle platby).
  function creditBreakdownHtml(t, kind) {
    if (!state.user || !t.items.length || !(t.creditMax > 0 || t.credit > 0)) return "";
    var row = kind === "modal" ? "cartm-line" : "cart-rowline";
    var note = kind === "modal" ? "cartm-empty" : "cart-note";
    var tag = kind === "modal" ? "span" : "b";
    var h = "<div class=\"" + row + "\"><span>Služby čištěné tepovačem</span><" + tag + ">" + fmt(t.eligible) + "</" + tag + "></div>" +
      "<div class=\"" + row + "\"><span>Kredit lze použít nejvýš</span><" + tag + ">" + fmt(t.creditMax) + "</" + tag + "></div>" +
      "<p class=\"" + note + "\" style=\"margin-top:2px\">(při využití kreditu se cena čištění tepovačem zastaví u 1 000 Kč a zbytek kreditu vám zůstane na příště)</p>";
    if (t.credit > 0) h += "<div class=\"" + row + "\"><span>Uplatněný kredit</span><" + tag + ">− " + fmt(t.credit) + "</" + tag + "></div>";
    return h;
  }

  // Vysvětlení pro zákazníka, když tvrdá validace při odeslání
  // objednávky srovná kredit na povolené maximum: kolik chtěl použít,
  // kolik jde použít a proč (konkrétní pravidlo, které rozhodlo).
  function creditCorrectionText(intended, max, freshBalance, t) {
    var reasons = [];
    if (t.eligible === 0) {
      reasons.push("kredit platí jen na služby čištěné tepovačem (sedačky, čalounění, kusové koberce a matrace) a tahle objednávka žádnou takovou službu neobsahuje");
    } else if (!t.eligibleOverMin) {
      reasons.push("kredit jde uplatnit jen na čištění tepovačem nad 1 000 Kč a čištění tepovačem v téhle objednávce je za " + fmt(t.eligible));
    } else {
      var shareCap = Math.floor(t.eligible * CREDIT_RULES.MAX_SHARE);
      var floorCap = t.eligible - CREDIT_RULES.MIN_ORDER_CZK;
      if (max === freshBalance) reasons.push("váš aktuální zůstatek kreditu je " + fmt(freshBalance));
      if (max === shareCap && shareCap < floorCap) reasons.push("víc kreditu teď uplatnit nejde – zbytek kreditu vám zůstane na příště");
      if (max === floorCap && floorCap < shareCap) reasons.push("za čištění tepovačem musí po uplatnění kreditu zůstat zaplaceno aspoň 1 000 Kč");
      if (!reasons.length) reasons.push("víc kreditu teď uplatnit nejde – zbytek kreditu vám zůstane na příště");
      if (t.eligible < t.raw) reasons.push("část objednávky nejsou služby čištěné tepovačem – na ty kredit neplatí");
    }
    return "Objednávku jsme zatím NEODESLALI.\n\nKredit jsme upravili z " + fmt(intended) + " na " + fmt(max) + ", protože " + reasons.join("; ") + ".\n\nZkontrolujte si prosím upravený souhrn a objednávku odešlete znovu.";
  }

  function renderCartModal() {
    var wrap = $("cartModalItems"); if (!wrap) return;
    var t = cartTotals();
    if (!t.items.length) {
      wrap.innerHTML = "<p class=\"cartm-empty\">Košík je zatím prázdný. Naklikejte si v objednávce, co chcete vyčistit – položky vám tu zůstanou uložené, i když košík zavřete.</p>";
    } else {
      wrap.innerHTML = "<div class=\"cartm-list\">" + t.items.map(function (it) {
        return "<div class=\"cartm-row\">" +
          "<div class=\"nm\">" + esc(it.name) + "<small>" + fmt(it.unit_price_czk) + " / ks</small></div>" +
          "<div class=\"cartm-step\"><button type=\"button\" data-cart-dec=\"" + esc(it.name) + "\" aria-label=\"Odebrat kus: " + esc(it.name) + "\">−</button><span class=\"q\">" + it.qty + "</span><button type=\"button\" data-cart-inc=\"" + esc(it.name) + "\" aria-label=\"Přidat kus: " + esc(it.name) + "\">+</button></div>" +
          "<div class=\"lt\">" + fmt(it.total_czk) + "</div>" +
          "<button type=\"button\" class=\"cartm-rm\" data-cart-rm=\"" + esc(it.name) + "\">odebrat</button>" +
          "</div>";
      }).join("") + "</div>";
      wrap.querySelectorAll("[data-cart-inc]").forEach(function (b) { b.addEventListener("click", function () { changeCalcQty(b.getAttribute("data-cart-inc"), 1); }); });
      wrap.querySelectorAll("[data-cart-dec]").forEach(function (b) { b.addEventListener("click", function () { changeCalcQty(b.getAttribute("data-cart-dec"), -1); }); });
      wrap.querySelectorAll("[data-cart-rm]").forEach(function (b) { b.addEventListener("click", function () { setCalcQty(b.getAttribute("data-cart-rm"), 0); }); });
    }
    var lines = $("cartModalLines");
    if (lines) {
      lines.innerHTML = t.total === 0 ? "" :
        "<div class=\"cartm-line\"><span>Celkem za čištění</span><span>" + fmt(t.total) + "</span></div>" +
        creditBreakdownHtml(t, "modal") +
        (t.voucherCzk > 0 ? "<div class=\"cartm-line\"><span>Dárkový poukaz " + esc(t.voucher.code) + "</span><span>− " + fmt(t.voucherCzk) + "</span></div>" : "") +
        (t.voucherCzk > 0 && voucherRemaining(t.voucher) - t.voucherCzk > 0 ? "<p class=\"cartm-empty\" style=\"margin-top:8px\">Z poukazu vám na kódu zbývá " + fmt(voucherRemaining(t.voucher) - t.voucherCzk) + " na další čištění.</p>" : "") +
        "<div class=\"cartm-line total\"><span>" + dueLabel() + "</span><span>" + fmt(t.due) + "</span></div>" +
        (!state.user && t.total > 0 ? "<p class=\"cartm-empty\" style=\"margin-top:8px\">Kredit z doporučení se odečte po přihlášení.</p>" : "") +
        (state.user && creditScopeNote(t) ? "<p class=\"cartm-empty\" style=\"margin-top:8px\">" + creditScopeNote(t) + "</p>" : "");
    }
    // E-mail pro připomínku: host ho zadává ručně, přihlášenému se
    // připomínka posílá na e-mail jeho účtu (pole se mu neukazuje).
    var emField = $("cartEmailField"), emNote = $("cartEmailNote");
    if (emField && emNote) {
      if (state.user) {
        emField.style.display = "none";
        emNote.style.display = "";
        emNote.textContent = "Když objednávku nedokončíte, pošleme vám po " + ABANDONED_HOURS + " hodinách připomínkový e-mail na adresu vašeho účtu (" + state.user.email + ").";
      } else {
        emField.style.display = "";
        emNote.style.display = "none";
      }
    }
    var goA = $("cartGoAccount"), goG = $("cartGoGuest");
    if (goA) goA.disabled = t.total === 0;
    if (goG) goG.disabled = t.total === 0;
  }
  function openCartModal() { renderCartModal(); var m = $("cartModal"); if (m) m.style.display = "flex"; }
  function closeCartModal() { var m = $("cartModal"); if (m) m.style.display = "none"; }

  function renderCart() {
    var box = $("cartBox"); if (!box) return;
    renderCartIndicator();
    var creditInfo = $("creditInfo"), amt = $("creditAmount"), chk = $("useCredit");
    // Nejdřív srovnat pole kreditu na povolené maximum, teprve pak počítat
    // součty – jinak by doplatek o jeden přepočet zaostával.
    if (state.user && amt && chk) {
      var pre = cartTotals();
      amt.max = pre.creditMax;
      if (chk.checked) { var v0 = parseInt(amt.value, 10) || 0; if (v0 <= 0 || v0 > pre.creditMax) amt.value = pre.creditMax; }
    }
    var t = cartTotals();
    if (!state.user) {
      creditInfo.innerHTML = "Kredit uvidíte po přihlášení. <a href=\"#\" id=\"creditLoginLink\">Přihlásit se / registrovat</a>";
      var link = $("creditLoginLink");
      if (link) link.addEventListener("click", function (e) { e.preventDefault(); openAuth(); });
      if (amt) { amt.disabled = true; amt.value = 0; }
      if (chk) { chk.disabled = true; chk.checked = false; }
    } else {
      // U volby kreditu se ukáže, kolik lze použít a proč případně míň:
      // kredit platí jen na služby čištěné tepovačem (Milan 20. 12. 2026).
      if (t.items.length && t.eligible === 0) {
        creditInfo.textContent = "Váš kredit: " + fmt(state.balance) + " · " + CREDIT_TEPOVAC_NONE;
      } else if (t.items.length && !t.eligibleOverMin) {
        // Čištění tepovačem v objednávce je do 1 000 Kč včetně –
        // kredit zatím nejde uplatnit, i když je celá zakázka dražší.
        creditInfo.textContent = "Váš kredit: " + fmt(state.balance) + " · " + CREDIT_MIN_ORDER_NOTE;
      } else if (t.floorCapped) {
        // Maximum určila podlaha čištění tepovačem, ne strop z ceny.
        creditInfo.textContent = "Váš kredit: " + fmt(state.balance) + " · u této objednávky lze použít nejvýš " + fmt(t.creditMax) + " — za čištění tepovačem musí po uplatnění kreditu zůstat zaplaceno aspoň 1 000 Kč.";
      } else if (creditScopeNote(t)) {
        creditInfo.textContent = "Váš kredit: " + fmt(state.balance) + " · u této objednávky lze použít nejvýš " + fmt(t.creditMax) + " — kredit se počítá jen ze služeb čištěných tepovačem.";
      } else {
        creditInfo.textContent = "Váš kredit: " + fmt(state.balance) + " · u této objednávky lze použít nejvýš " + fmt(t.creditMax) + ".";
      }
      if (amt) { amt.disabled = false; amt.max = t.creditMax; if (chk && chk.checked && (parseInt(amt.value, 10) || 0) > t.creditMax) amt.value = t.creditMax; if (chk && chk.checked && !(parseInt(amt.value, 10) > 0)) amt.value = t.creditMax; }
      if (chk) chk.disabled = false;
    }
    var cl = $("cartLines");
    if (cl) {
      if (t.total === 0) cl.innerHTML = "<p class=\"cart-note\">Nejdřív si v objednávce naklikejte, co chcete vyčistit.</p>";
      else cl.innerHTML =
        "<div class=\"cart-rowline\"><span>Celkem za čištění</span><b>" + fmt(t.total) + "</b></div>" +
        creditBreakdownHtml(t, "cart") +
        (t.voucherCzk > 0 ? "<div class=\"cart-rowline\"><span>Dárkový poukaz " + esc(t.voucher.code) + "</span><b>− " + fmt(t.voucherCzk) + "</b></div>" : "") +
        (t.voucherCzk > 0 && voucherRemaining(t.voucher) - t.voucherCzk > 0 ? "<p class=\"cart-note\" style=\"margin-top:6px\">Z poukazu vám na kódu zbývá " + fmt(voucherRemaining(t.voucher) - t.voucherCzk) + " na další čištění.</p>" : "") +
        "<div class=\"cart-rowline total\"><span>" + dueLabel() + "</span><b>" + fmt(t.due) + "</b></div>" +
        (state.user && creditScopeNote(t) ? "<p class=\"cart-note\" style=\"margin-top:6px\">" + creditScopeNote(t) + "</p>" : "");
    }
    renderVoucherState(); // stav zadaného dárkového poukazu u pole v košíku
    renderTimeOptions(); // odhad délky práce z košíku ovlivňuje volná okna
    validateBooking(false);
    persistCart(); // košík se při každé změně uloží (zavření nic nemaže)
  }

  // ---------- Rezervace: okna příjezdu a obsazenost dne ----------
  // Každá uložená rezervace drží Milana od začátku okna příjezdu po konec
  // práce (odhad z košíku, jinak 2,5 h) + 30 min na přesun. Nové okno se
  // s tímto pásmem nesmí překrýt – jinak by příjezd nešel reálně stihnout.
  function windowFree(startStr, jobMin) {
    var s = toMin(startStr), e = s + jobMin + TRAVEL_MIN;
    return !state.dayBookings.some(function (b) {
      var bs = toMin(String(b.booking_time).slice(0, 5));
      var be = bs + (b.est_minutes || DEFAULT_JOB_MIN) + TRAVEL_MIN;
      return s < be && bs < e;
    });
  }
  function renderTimeOptions() {
    var timeSel = $("bookTime"); if (!timeSel) return;
    var dateEl = $("bookDate");
    var dateV = dateEl ? dateEl.value : "";
    var cur = timeSel.value;
    var jobMin = estimateJobMinutes(cartItems());
    timeSel.innerHTML = "<option value=\"\">Vyberte okno příjezdu…</option>" + WINDOW_STARTS.map(function (t) {
      var free = !dateV || windowFree(t, jobMin);
      return "<option value=\"" + t + "\"" + (free ? "" : " disabled") + ">" + windowLabel(t) + (free ? "" : " – obsazeno") + "</option>";
    }).join("");
    if (cur) { var opt = timeSel.querySelector("option[value='" + cur + "']"); if (opt && !opt.disabled) timeSel.value = cur; }
  }
  function loadDayBookings() {
    var dateEl = $("bookDate");
    if (!dateEl || !dateEl.value) { state.dayBookings = []; renderTimeOptions(); return; }
    DB.dayBookings(dateEl.value).then(function (rows) {
      state.dayBookings = rows; renderTimeOptions(); validateBooking(false);
    }).catch(function () {});
  }

  // ---------- Rezervace: pravidla ----------
  function bookingRange() {
    var min = new Date(); min.setDate(min.getDate() + 7);
    var max = addMonths(new Date(), 1);
    return { min: min, max: max };
  }
  function isoOf(d) { return d.toISOString().slice(0, 10); }
  function validateBooking(showMsg) {
    var dateEl = $("bookDate"), timeEl = $("bookTime"), msg = $("bookMsg");
    if (!dateEl) return false;
    var r = bookingRange();
    dateEl.min = isoOf(r.min); dateEl.max = isoOf(r.max);
    var v = dateEl.value, ok = true, text = "";
    if (!v) { ok = false; text = "Vyberte den čištění (Po, Út, So nebo Ne, nejdřív za 7 dní, nejdál měsíc dopředu)."; }
    else {
      var d = new Date(v + "T12:00:00");
      if (d < new Date(isoOf(r.min) + "T00:00:00") || d > new Date(isoOf(r.max) + "T23:59:59")) { ok = false; text = "Termín musí být nejdřív za 7 dní a nejdál měsíc dopředu."; }
      else if (ALLOWED_DAYS.indexOf(d.getDay()) === -1) { ok = false; text = "V tento den nejezdím – čištění dělám jen v pondělí, úterý, sobotu a neděli."; }
      else if (state.blocked.some(function (b) { return b.date === v; })) { ok = false; text = "Tento den je bohužel obsazený/blokovaný, vyberte prosím jiný."; }
      else if (!timeEl.value) { ok = false; text = "Vyberte okno předpokládaného příjezdu."; }
      else if (!windowFree(timeEl.value, estimateJobMinutes(cartItems()))) { ok = false; text = "V tomto okně už nestihnu přijet kvůli jiné zakázce – vyberte prosím jiné okno."; }
      else text = "Termín je volný: " + fmtDate(v) + ", předpokládaný příjezd mezi " + timeEl.value + " a " + toHM(toMin(timeEl.value) + WINDOW_MIN) + ". Je to jen předpokládaný čas příjezdu na vaši adresu – přesný příjezd vám ještě potvrdím telefonicky nebo SMS.";
    }
    if (msg) { msg.textContent = showMsg || v ? text : ""; msg.className = "book-msg " + (ok ? "ok" : "err"); }
    return ok;
  }

  // =====================================================================
  // Stripe Checkout – INTEGRAČNÍ BOD (fáze 2)
  // Volá se JEN u objednávek se zvolenou platbou PŘEDEM kartou. Po
  // vytvoření objednávky se zavolá Edge Function (STRIPE_CHECKOUT_
  // ENDPOINT), která objednávku přepíše na Stripe Checkout session a
  // vrátí URL platební stránky. Webhook pak objednávku označí jako
  // zaplacenou a odečte použitý kredit (service role). U platby po
  // dokončení práce (payment_status 'po_praci') se Stripe nevolá.
  // =====================================================================
  function startStripeCheckout(order) {
    // Ukázkový režim ostrý endpoint nikdy nevolá (jen se simuluje).
    if (DEMO || !STRIPE_CHECKOUT_ENDPOINT) {
      alert("Objednávka byla vytvořena (č. " + order.id + ").\n\nSTAGING: Platba kartou přes Stripe Checkout se napojí ve fázi 2 – chybí Stripe klíče a platební funkce. V ostrém provozu by teď následovalo přesměrování na platební stránku Stripe.");
      return Promise.resolve();
    }
    return fetch(STRIPE_CHECKOUT_ENDPOINT, {
      method: "POST",
      headers: stripeFnHeaders(),
      body: JSON.stringify({ order_id: order.id })
    }).then(function (r) { return r.json(); }).then(function (data) {
      if (data && data.url) window.location.href = data.url;
      else throw new Error("Platební brána nevrátila adresu.");
    });
  }

  // =====================================================================
  // Dárkové poukazy – nákup a uplatnění
  // Nákup: kdokoli (i bez registrace), vždy předem kartou přes stejný
  // integrační bod Stripe Checkout jako objednávky. Kredit na nákup
  // poukazu použít NEJDE – ve formuláři nákupu žádná volba kreditu
  // není a účtuje se vždy plná cena. Po zaplacení systém vygeneruje
  // jedinečný kód, ukáže ho kupujícímu a je připravený k poslání
  // e-mailem (odeslání zajistí serverová část ve fázi 2 – viz brief).
  // Uplatnění: kód se zadává v košíku; poukaz je předplacená částka,
  // ne kredit – snižuje doplatek AŽ po kreditu a součet nikdy
  // neklesne pod 0 Kč.
  // =====================================================================
  // Jen ukázkový/staging krok: v ukázce je poukaz vydaný rovnou a
  // platba se jen simuluje hláškou. V OSTRÉM režimu se tahle funkce
  // vůbec nevolá – nákup tam jde rovnou přes DB.buyVoucher na
  // platební funkci (přesměrování na Stripe) a kód vydá až webhook.
  function startVoucherCheckout(voucher) {
    if (DEMO || !STRIPE_CHECKOUT_ENDPOINT) {
      alert("STAGING: Poukaz se platí kartou předem přes Stripe Checkout (stejný integrační bod jako objednávky) – napojí se ve fázi 2. V ostrém provozu by teď následovala platební stránka Stripe a kód poukazu by se vydal až po potvrzeném zaplacení.\n\nPro ukázku je poukaz rovnou vydaný s kódem " + voucher.code + ".");
      return Promise.resolve();
    }
    return Promise.resolve();
  }

  // Zobrazení vydaného poukazu kupujícímu (společné pro ukázkový
  // nákup i pro dohledání kódu po návratu z ostré platby).
  function showVoucherResult(v) {
    var res = $("voucherResult");
    if (!res) return;
    res.style.display = "block";
    res.innerHTML = "<b>Poukaz je váš!</b> Kód poukazu: <span class=\"voucher-code\">" + esc(v.code) + "</span><br>" +
      "Univerzální dárkový poukaz v hodnotě " + fmt(v.value_czk) + " · platí do " + fmtDate(v.expires_at) + ". Použít ho jde na cokoli z naší nabídky – všechny služby i dopravu mimo Brno. Když ho nevyčerpáte celý, zbytek vám zůstane na stejném kódu na další čištění.<br>" +
      "Kód si prosím uložte" + (v.buyer_email ? " – po zaplacení ho posíláme i na e-mail " + esc(v.buyer_email) : "") + ". Kdo poukaz dostane, zadá kód při objednávce do pole „Kód dárkového poukazu“ a hodnota se mu odečte z doplatku.";
  }

  // Návrat z ostré platby poukazu (?poukaz=ok&session_id=…): kód
  // vydal Stripe webhook po zaplacení – stránka si ho vyzvedne GET
  // dotazem na platební funkci. Webhook může chvilku meškat, proto
  // se dotaz párkrát zopakuje; když kód pořád není, zákazník dostane
  // hlášku, že kód dorazí e-mailem (posílá ho serverová část).
  function fetchVoucherAfterPayment(sessionId, triesLeft) {
    if (!STRIPE_CHECKOUT_ENDPOINT) return;
    fetch(STRIPE_CHECKOUT_ENDPOINT + "?session_id=" + encodeURIComponent(sessionId), { headers: stripeFnHeaders() })
      .then(function (r) { return r.json().then(function (data) { return { status: r.status, data: data }; }); })
      .then(function (out) {
        if (out.status === 200 && out.data && out.data.code) { showVoucherResult(out.data); return; }
        if (out.status === 404 && triesLeft > 0) {
          setTimeout(function () { fetchVoucherAfterPayment(sessionId, triesLeft - 1); }, 2500);
          return;
        }
        var res = $("voucherResult");
        if (res) {
          res.style.display = "block";
          res.innerHTML = "<b>Platba proběhla, děkujeme!</b> Kód poukazu se ještě zpracovává – pošleme vám ho e-mailem na adresu z platby. Kdyby do pár minut nedorazil, zavolejte nám prosím na 792 256 515.";
        }
      })
      .catch(function () {
        var res = $("voucherResult");
        if (res) {
          res.style.display = "block";
          res.innerHTML = "<b>Platba proběhla, děkujeme!</b> Kód poukazu vám pošleme e-mailem na adresu z platby. Kdyby nedorazil, zavolejte nám prosím na 792 256 515.";
        }
      });
  }

  function selectVoucherValue(value) {
    value = parseInt(value, 10) || 0;
    if (VOUCHER_VALUES.indexOf(value) === -1) return;
    selectedVoucherValue = value;
    document.querySelectorAll("[data-voucher-value]").forEach(function (b) {
      b.classList.toggle("sel", parseInt(b.getAttribute("data-voucher-value"), 10) === value);
    });
    var pr = $("voucherSelectedPrice");
    if (pr) pr.textContent = fmt(value);
  }

  function buyVoucher() {
    var email = (($("voucherEmail") || {}).value || "").trim();
    var name = (($("voucherName") || {}).value || "").trim();
    var msg = $("voucherMsg");
    var fail = function (text) { if (msg) { msg.textContent = text; msg.className = "book-msg err"; } };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { fail("Zadejte prosím platný e-mail – na něj vám po zaplacení pošleme kód poukazu."); return; }
    if (msg) { msg.textContent = ""; msg.className = "book-msg"; }
    // Cena je vždy plná hodnota poukazu – žádný kredit, žádná sleva,
    // žádná volba platby po práci. Platí se předem kartou.
    DB.buyVoucher({ value_czk: selectedVoucherValue, buyer_email: email, buyer_name: name || null }).then(function (v) {
      // Ostrý režim: DB.buyVoucher už přesměroval na platební stránku
      // Stripe (v.pending) – kód se v prohlížeči NEvydává, vydá ho
      // webhook po zaplacení a stránka si ho po návratu dohledá
      // (fetchVoucherAfterPayment). Tady se jen ukáže, že platba běží.
      if (v && v.pending) {
        if (msg) { msg.textContent = "Přesměrováváme vás na platební stránku…"; msg.className = "book-msg"; }
        return v;
      }
      return startVoucherCheckout(v).then(function () { return v; });
    }).then(function (v) {
      if (v && v.pending) return; // ostrá platba právě probíhá na Stripe
      showVoucherResult(v);
    }).catch(function (e) { fail("Poukaz se nepodařilo koupit: " + e.message); });
  }

  function voucherMsg(text, okFlag) {
    var m = $("cartVoucherMsg");
    if (m) { m.textContent = text; m.className = "cart-note" + (text ? (okFlag ? " ok-text" : " err-text") : ""); }
  }
  function applyVoucher() {
    var inp = $("voucherCode");
    var code = ((inp && inp.value) || "").trim().toUpperCase();
    if (!code) { voucherMsg("Nejdřív zadejte kód poukazu.", false); return; }
    // Rozdávací poukaz (MKF-ROZ-…) sem nepatří – uplatňuje se po
    // přihlášení v účtu zákazníka, kde se připíše jako kredit.
    // Napovíme, ať ho zákazník nezkouší v košíku pořád dokola.
    if (code.indexOf(GIVEAWAY_PREFIX) === 0) { voucherMsg("Tohle je rozdávací poukaz – ten se v košíku nezadává. Přihlaste se (nebo zaregistrujte) a kód zadejte ve svém účtu, připíšeme vám ho jako kredit 200 Kč.", false); return; }
    DB.findVoucher(code).then(function (v) {
      if (!v) { voucherMsg("Tento kód jsme nenašli. Zkontrolujte ho prosím a zkuste to znovu.", false); return; }
      if (v.status === "zruseny") { voucherMsg("Tento poukaz byl zrušený, použít ho nejde.", false); return; }
      if (voucherRemaining(v) <= 0) { voucherMsg("Tento poukaz už je celý vyčerpaný.", false); return; }
      if (v.status !== "vydany" || voucherExpired(v)) { voucherMsg("Tomuto poukazu už skončila platnost, použít ho nejde.", false); return; }
      appliedVoucher = { code: v.code, value_czk: v.value_czk, remaining_czk: voucherRemaining(v), expires_at: v.expires_at };
      voucherMsg("", true);
      renderCart(); renderCartModal();
    }).catch(function (e) { voucherMsg("Poukaz se nepodařilo ověřit: " + e.message, false); });
  }
  function removeVoucher() {
    appliedVoucher = null;
    var inp = $("voucherCode"); if (inp) inp.value = "";
    voucherMsg("", true);
    renderCart(); renderCartModal();
  }
  // ---------- Rozdávací poukaz v profilu ----------
  // Držitel tištěného poukazu zadá kód ve svém účtu; systém mu
  // připíše 200 Kč jako kredit (DB.redeemGiveawayVoucher – v ukázce
  // DemoDB, ostře funkce giveaway_redeem). Hlášky podle výsledku:
  function giveawayMsg(text, okFlag) {
    var m = $("giveawayMsg");
    if (m) { m.textContent = text || ""; m.style.color = text ? (okFlag ? "#1e6b3c" : "#b3261e") : ""; }
  }
  function redeemGiveaway() {
    if (!state.user) { openAuth("register"); return; }
    var inp = $("giveawayCode");
    var code = ((inp && inp.value) || "").trim();
    if (!code) { giveawayMsg("Nejdřív zadejte kód z poukazu.", false); return; }
    DB.redeemGiveawayVoucher(state.user.id, code).then(function (res) {
      if (res.result === "ok") {
        giveawayMsg("Hotovo! Připsali jsme vám kredit " + fmt(res.amount_czk) + " – platí do " + fmtDate(res.credit_expires_at) + " a použijete ho u další objednávky (stejná pravidla jako pro ostatní kredit).", true);
        if (inp) inp.value = "";
        refreshAll();
      } else if (res.result === "darovy") {
        giveawayMsg("Tohle je koupený dárkový poukaz – ten se nezadává tady, ale v košíku při objednávce do pole „Kód dárkového poukazu“. Tady v účtu se uplatňují jen tištěné rozdávací poukazy (kód MKF-ROZ-…).", false);
      } else if (res.result === "jiz_mate") {
        giveawayMsg("Rozdávací poukaz už jste na tomto účtu jeden uplatnili – na jeden účet jde použít jen jeden.", false);
      } else if (res.result === "bonus_jiz_mate") {
        giveawayMsg("Startovní bonus 200 Kč už jste získali při registraci – na jeden účet jde jen jeden startovní bonus. Poukaz jsme vám nespotřebovali, můžete ho dát někomu jinému.", false);
      } else if (res.result === "jiz_pouzit") {
        giveawayMsg("Tento poukaz už byl použitý – každý kód jde uplatnit jen jednou.", false);
      } else if (res.result === "prosly") {
        giveawayMsg("Tomuto poukazu už skončila platnost, uplatnit ho nejde.", false);
      } else if (res.result === "zruseny") {
        giveawayMsg("Tento poukaz byl zrušený, uplatnit ho nejde.", false);
      } else {
        giveawayMsg("Tento kód jsme nenašli. Zkontrolujte ho prosím a zkuste to znovu.", false);
      }
    }).catch(function (e) { giveawayMsg("Poukaz se nepodařilo uplatnit: " + e.message, false); });
  }
  // Stav zadaného poukazu u pole v košíku (zůstatek na kódu, kolik
  // se z této objednávky použije a kolik na kódu zbývá + odebrat).
  function renderVoucherState() {
    var st = $("cartVoucherState"), inp = $("voucherCode"), btn = $("voucherApplyBtn");
    if (!st) return;
    if (appliedVoucher) {
      var t = cartTotals();
      var rem = voucherRemaining(appliedVoucher);
      var left = rem - t.voucherCzk;
      st.style.display = "";
      st.innerHTML = "Poukaz <b>" + esc(appliedVoucher.code) + "</b> – na kódu máte " + fmt(rem) + ". Z této objednávky se použije " + fmt(t.voucherCzk) + " a na kódu vám zbývá " + fmt(left) + ". <button type=\"button\" class=\"mini-btn\" id=\"voucherRemoveBtn\">Odebrat poukaz</button>";
      var rb = $("voucherRemoveBtn");
      if (rb) rb.addEventListener("click", removeVoucher);
      if (inp) inp.disabled = true;
      if (btn) btn.disabled = true;
    } else {
      st.style.display = "none";
      st.innerHTML = "";
      if (inp) inp.disabled = false;
      if (btn) btn.disabled = false;
    }
  }

  // Předvyplnění údajů z profilu do kalkulačky (jen prázdná pole –
  // co zákazník sám přepsal, se mu nepřepisuje). Adresa z profilu je
  // místo čištění z registrace.
  function prefillCalcFromProfile() {
    if (!state.user) return;
    var n = $("calcName"), a = $("calcAddress"), p = $("calcPhone");
    if (n && !n.value && state.user.full_name) n.value = state.user.full_name;
    if (a && !a.value) { var t = profileAddressText(state.user); if (t) a.value = t; }
    if (p && !p.value && state.user.phone) p.value = state.user.phone;
  }

  // Nepovinné údaje k adrese čištění (patro / výtah) z objednávkového
  // formuláře – ukládají se k objednávce a Milan je vidí v administraci
  // v rozpisu objednávky ještě před výjezdem.
  function floorElevatorFromForm() {
    var f = (($("orderFloor") || {}).value || "").trim() || null;
    var ev = ($("orderElevator") || {}).value || "";
    return { floor: f, elevator: ev === "ano" ? true : (ev === "ne" ? false : null) };
  }

  function submitOrder() {
    var t = cartTotals();
    if (t.total === 0) { alert("Nejdřív si v objednávce naklikejte, co chcete vyčistit."); return; }
    if (!state.user) { openAuth(); return; }
    if (!validateBooking(true)) { $("bookMsg").scrollIntoView({ behavior: "smooth", block: "center" }); return; }
    var name = ($("calcName") || {}).value || state.user.full_name || "";
    var address = ($("calcAddress") || {}).value || profileAddressText(state.user) || "";
    var phone = ($("calcPhone") || {}).value || state.user.phone || "";
    if (!name.trim() || !address.trim() || !phone.trim()) { alert("Vyplňte prosím v objednávce jméno, adresu a telefon – bez nich objednávku nejde odeslat."); return; }
    var payMethod = selectedPayMethod();
    // TVRDÁ VALIDACE PŘED ODESLÁNÍM (Milan 20. 12. 2026): systém
    // pravidla aktivně hlídá – objednávka, která je porušuje, se vůbec
    // neodešle. Kredit se přepočítá z aktuálních položek košíku a
    // z ČERSTVÉHO zůstatku zákazníka (znovu načteného z databáze, ne
    // z toho, co ukazuje stránka) a zadaný dárkový poukaz se znovu
    // ověří. Když něco nesedí (zastaralá hodnota v UI, mezitím
    // změněný zůstatek, ručně pozměněná data), objednávka se
    // NEODEŠLE, kredit se srovná na povolené maximum / neplatný
    // poukaz se odebere a zákazník dostane srozumitelné vysvětlení,
    // co se upravilo a proč. POZOR: stejný přepočet musí před
    // odečtením kreditu a uplatněním poukazu dělat i serverová část
    // (Stripe webhook / Edge Function) – klientská kontrola sama
    // nestačí (viz brief).
    var blocked = false;
    DB.myLedger(state.user.id).then(function (ledger) {
      var freshBalance = creditBalance(ledger);
      state.ledger = ledger; state.balance = freshBalance; // srovnat zobrazený stav s databází
      var max = maxCreditForOrder(freshBalance, t.eligible);
      if (t.credit > max) {
        blocked = true;
        var amt = $("creditAmount");
        if (amt) amt.value = max;
        renderCart();
        var cbx = $("cartBox"); if (cbx) cbx.scrollIntoView({ behavior: "smooth", block: "center" });
        alert(creditCorrectionText(t.credit, max, freshBalance, t));
        return null; // objednávka se NEODESÍLÁ
      }
      return (appliedVoucher ? DB.findVoucher(appliedVoucher.code) : Promise.resolve(null)).then(function (fresh) {
        if (appliedVoucher && (!fresh || fresh.status !== "vydany" || voucherExpired(fresh) || voucherRemaining(fresh) < t.voucherCzk)) {
          blocked = true;
          var badCode = appliedVoucher.code;
          appliedVoucher = null;
          renderCart();
          var cb2 = $("cartBox"); if (cb2) cb2.scrollIntoView({ behavior: "smooth", block: "center" });
          alert("Objednávku jsme zatím NEODESLALI.\n\nDárkový poukaz " + badCode + " už nejde použít v této výši (byl mezitím vyčerpaný, zrušený, nebo mu skončila platnost), proto jsme ho z objednávky odebrali. Zkontrolujte si prosím souhrn a objednávku odešlete znovu.");
          return null; // objednávka se NEODESÍLÁ
        }
        var order = {
          user_id: state.user.id, channel: "web",
          items: t.items, total_czk: t.total, credit_used_czk: t.credit,
          voucher_code: t.voucher ? t.voucher.code : null, voucher_czk: t.voucherCzk,
          amount_due_czk: t.due, payment_status: payMethod === "po_praci" ? "po_praci" : "ceka_na_platbu",
          customer_name: name.trim(), customer_address: address.trim(), customer_phone: phone.trim(),
          note: (($("calcNoteField") || {}).value || "").trim() || null, floor: floorElevatorFromForm().floor, elevator: floorElevatorFromForm().elevator
        };
        var startT = $("bookTime").value;
        // Ukládá se okno předpokládaného příjezdu + odhad délky práce z košíku
        // (jinak 2,5 h); podle nich se počítá obsazenost dne a konec práce.
        var booking = {
          booking_date: $("bookDate").value, booking_time: startT,
          arrival_window: windowLabel(startT),
          arrival_end: toHM(toMin(startT) + WINDOW_MIN),
          est_minutes: estimateJobMinutes(t.items)
        };
        return DB.createOrder(order, booking).then(function (o) {
          // Z poukazu se hned odečte jen částka téhle objednávky
          // (zůstatek na kódu zůstává na další objednávky), ať stejný
          // zůstatek nejde slíbit dvakrát.
          if (t.voucher) DB.redeemVoucher(t.voucher.code, o.id, t.voucherCzk).catch(function () {});
          appliedVoucher = null;
          // Objednávka je dokončená → záznam košíku se uzavře (smaže), aby
          // na něj nikdy nepřišla připomínka nedokončené objednávky. Podpis
          // objednané podoby si pamatujeme, ať se tentýž obsah (kalkulačka
          // položky dál ukazuje) hned neuloží jako nový otevřený košík;
          // jakákoli další změna množství ukládání zase zapne.
          cartClosedSig = JSON.stringify(t.items) + "|" + cartEmailValue();
          try { localStorage.removeItem(CART_LS_KEY); } catch (e) {}
          DB.clearCart(state.user.id, state.user.email).catch(function () {});
          var od = $("orderDone");
          if (od) {
            od.style.display = "block";
            od.textContent = "Objednávka přijata. Předpokládaný příjezd: " + fmtDate(booking.booking_date) + " mezi " + booking.arrival_window.replace("–", " a ") + ". Přesný čas příjezdu vám ještě potvrdím telefonicky nebo SMS." + payConfirmText(payMethod);
          }
          // Platba po dokončení práce: žádný Stripe – objednávka je hotová
          // odesláním a platí se až po vyčištění u zákazníka doma.
          return payMethod === "po_praci" ? o : startStripeCheckout(o);
        });
      });
    }).then(function () { if (!blocked) { refreshAll(); loadDayBookings(); } }).catch(function (e) { alert("Objednávku se nepodařilo odeslat: " + e.message); });
  }

  // Objednávka hosta BEZ registrace: stejný tok jako s účtem (výběr
  // dne a okna příjezdu, jméno/adresa/telefon z kalkulačky), ale
  // kredit se NIKDY neodečítá (cartTotals dává bez přihlášení
  // creditMax = 0 a tady se credit_used_czk natvrdo ukládá 0) a
  // objednávka nemá majitele (user_id = null). V ostrém režimu
  // hostovskou objednávku zakládá serverová funkce přes
  // DB.createGuestOrder (service role; user_id je u hosta NULL –
  // schema-9.sql); ve stagingu běží ukázkový režim.
  function submitGuestOrder() {
    var t = cartTotals();
    if (t.total === 0) { alert("Nejdřív si v objednávce naklikejte, co chcete vyčistit."); return; }
    if (state.user) { submitOrder(); return; } // přihlášený nejde „jako host" – má svůj účet a kredit
    if (!validateBooking(true)) { $("bookMsg").scrollIntoView({ behavior: "smooth", block: "center" }); return; }
    var name = (($("calcName") || {}).value || "").trim();
    var address = (($("calcAddress") || {}).value || "").trim();
    var phone = (($("calcPhone") || {}).value || "").trim();
    if (!name || !address || !phone) { alert("Vyplňte prosím v objednávce jméno, adresu a telefon – bez nich objednávku nejde odeslat."); return; }
    var payMethod = selectedPayMethod();
    // I u hosta se zadaný dárkový poukaz před odesláním znovu ověří
    // (mohl mezitím propadnout nebo ho někdo uplatnil) – neplatný
    // poukaz objednávku zablokuje stejně jako u objednávky s účtem.
    // Kredit host nemá nikdy: credit_used_czk se ukládá natvrdo 0
    // a doplatek snižuje jen poukaz (amount_due_czk = t.due).
    var blocked = false;
    (appliedVoucher ? DB.findVoucher(appliedVoucher.code) : Promise.resolve(null)).then(function (fresh) {
      if (appliedVoucher && (!fresh || fresh.status !== "vydany" || voucherExpired(fresh) || voucherRemaining(fresh) < t.voucherCzk)) {
        blocked = true;
        var badCode = appliedVoucher.code;
        appliedVoucher = null;
        renderCart();
        var cbx = $("cartBox"); if (cbx) cbx.scrollIntoView({ behavior: "smooth", block: "center" });
        alert("Objednávku jsme zatím NEODESLALI.\n\nDárkový poukaz " + badCode + " už nejde použít v této výši (byl mezitím vyčerpaný, zrušený, nebo mu skončila platnost), proto jsme ho z objednávky odebrali. Zkontrolujte si prosím souhrn a objednávku odešlete znovu.");
        return null; // objednávka se NEODESÍLÁ
      }
      var order = {
        user_id: null, channel: "web",
        items: t.items, total_czk: t.total, credit_used_czk: 0,
        voucher_code: t.voucher ? t.voucher.code : null, voucher_czk: t.voucherCzk,
        amount_due_czk: t.due, payment_status: payMethod === "po_praci" ? "po_praci" : "ceka_na_platbu",
        customer_name: name, customer_address: address, customer_phone: phone,
        note: (($("calcNoteField") || {}).value || "").trim() || null, floor: floorElevatorFromForm().floor, elevator: floorElevatorFromForm().elevator
      };
      var startT = $("bookTime").value;
      var booking = {
        booking_date: $("bookDate").value, booking_time: startT,
        arrival_window: windowLabel(startT),
        arrival_end: toHM(toMin(startT) + WINDOW_MIN),
        est_minutes: estimateJobMinutes(t.items)
      };
      // V ukázkovém režimu založí objednávku DemoDB (user_id = null);
      // v ostrém režimu serverová funkce přes DB.createGuestOrder
      // (service role) – ta u platby předem vrátí i adresu platební
      // stránky (o.url), u platby po práci jen potvrzení vzniku.
      return DB.createGuestOrder(order, booking).then(function (o) {
        // Uplatnění poukazu v ukázce označí rovnou web; v ostrém
        // režimu ho provede serverová funkce / webhook (z prohlížeče
        // to nejde – tabulka vouchers nemá klientské RLS politiky).
        if (DEMO && t.voucher) DB.redeemVoucher(t.voucher.code, o.id, t.voucherCzk).catch(function () {});
        appliedVoucher = null;
        cartClosedSig = JSON.stringify(t.items) + "|" + cartEmailValue();
        try { localStorage.removeItem(CART_LS_KEY); } catch (e) {}
        DB.clearCart(null, cartEmailValue()).catch(function () {});
        // Ostrý režim + platba předem: přesměrovat na platební
        // stránku Stripe (potvrzení objednávky přijde po návratu).
        if (o && o.url) { window.location.href = o.url; return o; }
        var od = $("orderDone");
        if (od) {
          od.style.display = "block";
          od.textContent = "Objednávka přijata (bez registrace, bez kreditu). Předpokládaný příjezd: " + fmtDate(booking.booking_date) + " mezi " + booking.arrival_window.replace("–", " a ") + ". Přesný čas příjezdu vám ještě potvrdím telefonicky nebo SMS." + payConfirmText(payMethod);
        }
        // Platba po dokončení práce: žádný Stripe – platí se až po
        // vyčištění u zákazníka doma (stejně jako u objednávky s účtem).
        // V ukázce se předem placená hostovská objednávka dál řídí
        // staging hláškou Stripe bodu; v ostrém režimu už k
        // přesměrování došlo výš (o.url).
        return payMethod === "po_praci" ? o : startStripeCheckout(o);
      });
    }).then(function () { if (!blocked) { refreshAll(); loadDayBookings(); } }).catch(function (e) { alert("Objednávku se nepodařilo odeslat: " + e.message); });
  }

  // ---------- Profil ----------
  function renderProfile() {
    var sec = $("muj-ucet"); if (!sec) return;
    if (!state.user) { sec.style.display = "none"; return; }
    // Zaměstnanec není zákazník – zákaznický profil se mu neukazuje,
    // má vlastní sekci „Moje zakázky" (renderEmployee).
    if (isEmployeeUser(state.user)) { sec.style.display = "none"; return; }
    sec.style.display = "";
    $("profName").textContent = state.user.full_name || state.user.email;
    // Vlastní kód doporučení (ke zkopírování a poslání známým).
    var rc = $("profRefCode");
    if (rc) rc.textContent = state.user.referral_code || "—";
    // Formulář úpravy telefonu a adresy čištění = aktuální údaje.
    var ep = $("profEditPhone"), es = $("profEditStreet"), ec = $("profEditCity"), ez = $("profEditZip");
    if (ep) ep.value = state.user.phone || "";
    if (es) es.value = state.user.address_street || "";
    if (ec) ec.value = state.user.address_city || "";
    if (ez) ez.value = state.user.address_zip || "";
    $("profCredit").textContent = fmt(state.balance);
    var exp = nearestExpiry(state.ledger);
    $("profExpiry").textContent = state.balance > 0 && exp ? fmtDate(exp) : "—";
    var tbody = $("ledgerBody");
    tbody.innerHTML = state.ledger.length ? state.ledger.slice().sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); }).map(function (e) {
      return "<tr><td>" + fmtDate(e.created_at) + "</td><td>" + esc(CREDIT_RULES.REASON_LABELS[e.reason] || e.reason) + "</td><td class=\"" + (e.amount > 0 ? "plus" : "minus") + "\">" + (e.amount > 0 ? "+" : "−") + " " + fmt(Math.abs(e.amount)) + "</td><td>" + (e.amount > 0 ? fmtDate(e.expires_at) : "—") + "</td></tr>";
    }).join("") : "<tr><td colspan=\"4\">Zatím žádné pohyby kreditu.</td></tr>";
    Promise.all([DB.myReferralCount(state.user.id), DB.myBookings(state.user.id), DB.myOrders(state.user.id)]).then(function (x) {
      $("profReferrals").textContent = x[0];
      var bookings = x[1], orders = x[2];
      $("profSaved").textContent = fmt(totalSaved(orders));
      $("myBookings").innerHTML = bookings.length ? bookings.map(function (b) { return "<li><b>" + fmtDate(b.booking_date) + "</b> – předpokládaný příjezd " + esc(windowOf(b)) + " (přesný čas potvrdím telefonem/SMS) – stav: " + esc(BOOKING_STATUS_LABELS[b.status] || b.status) + "</li>"; }).join("") : "<li>Zatím žádné rezervace.</li>";
      // Historie objednávek: minulá i naplánovaná; u objednávky s rezervací
      // se ukáže datum čištění a okno příjezdu, u hotové i kolik ušetřila.
      var byOrder = {};
      bookings.forEach(function (b) { if (b.order_id) byOrder[b.order_id] = b; });
      var todayIso = new Date().toISOString().slice(0, 10);
      $("myOrders").innerHTML = orders.length ? orders.slice().sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); }).map(function (o) {
        var bk = byOrder[o.id];
        var planned = bk && bk.status !== "zrusena" && bk.status !== "hotovo" && bk.booking_date >= todayIso;
        var head = planned ? "<b>Naplánováno na " + fmtDate(bk.booking_date) + "</b>" : "<b>" + fmtDate(o.created_at) + "</b>";
        var saved = orderSaved(o);
        return "<li>" + head + " – " + esc((o.items || []).map(function (i) { return i.qty + "× " + i.name; }).join(", ")) +
          " · celkem " + fmt(o.total_czk) +
          (o.credit_used_czk ? " · kredit −" + fmt(o.credit_used_czk) : "") +
          " · k úhradě " + fmt(o.amount_due_czk) +
          " · stav: " + esc(ORDER_STATUS_LABELS[o.payment_status] || o.payment_status) +
          (bk ? " · předpokládaný příjezd " + esc(windowOf(bk)) : "") +
          (saved > 0 ? " · <b>ušetřeno " + fmt(saved) + "</b>" : "") + "</li>";
      }).join("") : "<li>Zatím žádné objednávky.</li>";
    });
    // Screenshot recenze: náhled + stav ověření.
    DB.myReviewProof(state.user.id).then(function (proof) {
      var wrap = $("proofPreviewWrap"), none = $("proofNone");
      if (!wrap) return;
      if (proof && proof.img) {
        wrap.style.display = "";
        if (none) none.style.display = "none";
        $("proofPreview").src = proof.img;
        $("proofStatus").textContent = proof.status === "overeno"
          ? "Stav: recenzi jsme ověřili – děkujeme! Odměna za doporučení je připsaná, nebo ji připíšeme po prvním čištění nového zákazníka."
          : "Stav: čeká na ověření – screenshot zkontrolujeme a dáme vědět.";
      } else {
        wrap.style.display = "none";
        if (none) none.style.display = "";
      }
    }).catch(function () {});
  }

  // =====================================================================
  // Zaměstnanec / řidič: moje zakázky, jízda „Jsem na cestě", fotky
  // před/po a dokončení. Stejné ovládání používá zaměstnanec ve své
  // sekci i Milan v administraci u zakázek přiřazených jemu samotnému.
  //
  // PRAVIDLA (Milan 20. 12. 2026): sdílení polohy se zapíná ručně
  // tlačítkem „Jsem na cestě" vždy jen pro JEDNU konkrétní zakázku.
  // Polohu pak vidí jen zákazník této zakázky přes svůj sledovací
  // odkaz (a u zaměstnance navíc Milan v administraci). Po ukončení
  // jízdy / dokončení zakázky se sdílení samo vypne – další zákazník
  // neuvidí nic, dokud řidič u jeho zakázky znovu neklepne.
  // Zaměstnanec polohu nikoho nevidí (ani Milanovu, ani svou zpětně).
  // =====================================================================
  var WORK_STATUS_LABELS = { nova: "Nová – čeká na potvrzení", potvrzena: "Potvrzená", hotovo: "Hotovo" };

  function driverErr(e) { alert("Nepodařilo se: " + (e && e.message ? e.message : e)); }
  function photoCounts(photos) {
    var c = { pred: 0, po: 0 };
    (photos || []).forEach(function (p) { if (p.kind === "pred") c.pred++; else if (p.kind === "po") c.po++; });
    return c;
  }

  // Krokový průchod zakázkou (zjednodušení pohledu, Milan 20. 12. 2026):
  // Krok 1 jízda, Krok 2 fotky před, Krok 3 fotky po, Krok 4 hotovo.
  // Jen prezentace – všechny data-* háčky a třídy pro JS zůstávají.
  function driverControlsHtml(o, photos) {
    var c = photoCounts(photos);
    var canFinish = o.work_status !== "hotovo" && c.pred >= 2 && c.po >= 2;
    var h = "<div class=\"ord-flow-title\">Průběh zakázky</div>";
    h += "<div class=\"step-block\">";
    h += "<div class=\"step-head\"><span class=\"step-num\">1</span><span>Jízda k zákazníkovi</span></div>";
    h += "<div class=\"emp-actions\">";
    if (o.work_status === "nova") h += "<button type=\"button\" class=\"mini-btn\" data-emp-confirm=\"" + o.id + "\">Potvrdit zakázku</button> ";
    if (o.work_status !== "hotovo") {
      if (o.ride_active) h += "<span class=\"ride-status on\">● Sdílím polohu – jsem na cestě</span> <button type=\"button\" class=\"mini-btn\" data-emp-stop=\"" + o.id + "\">Ukončit jízdu</button>";
      else h += "<button type=\"button\" class=\"mini-btn\" data-emp-start=\"" + o.id + "\">Jsem na cestě</button>";
    } else if (o.ride_active) {
      h += "<span class=\"ride-status on\">● Sdílím polohu</span>";
    }
    h += "</div></div>";
    h += "<div class=\"photo-block\">";
    ["pred", "po"].forEach(function (kind) {
      var list = (photos || []).filter(function (p) { return p.kind === kind; });
      h += "<div class=\"step-block\">";
      h += "<div class=\"step-head\"><span class=\"step-num\">" + (kind === "pred" ? "2" : "3") + "</span><span>Fotky " + (kind === "pred" ? "PŘED zahájením" : "PO dokončení") + " – " + list.length + "/2</span></div>";
      h += "<div class=\"photo-thumbs\">" + (list.length ? list.map(function (p) { return "<img data-photo-kind=\"" + kind + "\" src=\"" + esc(p.img) + "\" alt=\"Fotka " + (kind === "pred" ? "před" : "po") + " u zakázky\">"; }).join("") : "<span class=\"photo-empty\">Zatím žádné fotky.</span>") + "</div>";
      if (o.work_status !== "hotovo") h += "<label class=\"mini-btn photo-add\">+ Přidat fotku " + (kind === "pred" ? "před" : "po") + "<input type=\"file\" accept=\"image/*\" multiple data-photo-input=\"" + kind + "\" data-photo-order=\"" + o.id + "\" hidden></label>";
      h += "</div>";
    });
    h += "<p class=\"photo-hint\">" + (o.work_status === "hotovo"
      ? "Zakázka je dokončená, sdílení polohy je vypnuté."
      : (canFinish
        ? "Fotky jsou kompletní – zakázku můžete označit jako hotovou."
        : "K dokončení zakázky potřebujete aspoň 2 fotky před a 2 fotky po (teď máte před " + c.pred + " a po " + c.po + ").")) + "</p>";
    h += "</div>";
    h += "<div class=\"step-block\">";
    h += "<div class=\"step-head\"><span class=\"step-num\">4</span><span>Dokončení</span></div>";
    h += "<div class=\"emp-actions\"><button type=\"button\" class=\"mini-btn btn-finish\" data-emp-finish=\"" + o.id + "\"" + (canFinish ? "" : " disabled") + ">Hotovo – dokončit zakázku</button></div>";
    h += "</div>";
    return h;
  }

  function bindDriverControls(root) {
    if (!root) return;
    root.querySelectorAll("[data-emp-confirm]").forEach(function (b) { b.addEventListener("click", function () { DB.employeeConfirmOrder(b.getAttribute("data-emp-confirm")).then(function () { refreshAll(); }).catch(driverErr); }); });
    root.querySelectorAll("[data-emp-start]").forEach(function (b) { b.addEventListener("click", function () { startRide(b.getAttribute("data-emp-start")); }); });
    root.querySelectorAll("[data-emp-stop]").forEach(function (b) { b.addEventListener("click", function () { stopRide(b.getAttribute("data-emp-stop")); }); });
    root.querySelectorAll("[data-emp-finish]").forEach(function (b) { b.addEventListener("click", function () { finishOrder(b.getAttribute("data-emp-finish")); }); });
    root.querySelectorAll("[data-photo-input]").forEach(function (inp) { inp.addEventListener("change", function () { if (inp.files && inp.files.length) processPhotoFiles(inp.getAttribute("data-photo-order"), inp.getAttribute("data-photo-input"), inp.files); }); });
  }

  // Nahrání fotek: v ukázkovém režimu se soubor přečte jako data URL
  // (náhled i uložení v ukázkové DB – URL.createObjectURL by po
  // obnovení stránky neplatila), v ostrém jde skutečný soubor do
  // Storage bucketu 'order-photos' přes DB.employeeAddPhoto.
  function processPhotoFiles(orderId, kind, files) {
    var list = Array.prototype.slice.call(files || []);
    if (!list.length) return Promise.resolve();
    var chain = Promise.resolve();
    list.forEach(function (f) {
      chain = chain.then(function () {
        if (DEMO) {
          return new Promise(function (res, rej) {
            var reader = new FileReader();
            reader.onload = function () { res(String(reader.result)); };
            reader.onerror = function () { rej(new Error("Fotku se nepodařilo načíst.")); };
            reader.readAsDataURL(f);
          }).then(function (dataUrl) { return DB.employeeAddPhoto(orderId, kind, dataUrl); });
        }
        return DB.employeeAddPhoto(orderId, kind, f);
      });
    });
    return chain.then(function () { refreshAll(); }).catch(driverErr);
  }
  window.MKPhotos = { handle: processPhotoFiles };

  // ---------- Jízda: odesílání polohy ----------
  // Poloha se posílá JEN při aktivní jízdě konkrétní zakázky a jen
  // dokud je aplikace otevřená (omezení prohlížeče/PWA). V ukázkovém
  // režimu se poloha simuluje pohybem po přímce napříč Brnem.
  var rideWatch = { orderId: null, watchId: null, timer: null, lastPing: 0, simT: 0 };
  var RIDE_SIM_FROM = { lat: 49.1725, lng: 16.5755 };
  var RIDE_SIM_TO = { lat: 49.2125, lng: 16.6455 };
  function stopRideWatch() {
    if (rideWatch.watchId != null && navigator.geolocation && navigator.geolocation.clearWatch) { try { navigator.geolocation.clearWatch(rideWatch.watchId); } catch (e) {} }
    if (rideWatch.timer) clearInterval(rideWatch.timer);
    rideWatch.watchId = null; rideWatch.timer = null; rideWatch.orderId = null;
  }
  function pushPing(orderId, lat, lng) {
    if (!state.user) return;
    DB.employeeAddPing(orderId, lat, lng, state.user.id).then(function () { refreshTracking(false); }).catch(function () {});
  }
  function startRide(orderId) {
    DB.employeeStartRide(orderId).then(function () {
      stopRideWatch();
      rideWatch.orderId = orderId; rideWatch.simT = 0; rideWatch.lastPing = 0;
      if (DEMO) {
        var step = function () {
          rideWatch.simT = Math.min(1, rideWatch.simT + 0.1);
          pushPing(orderId,
            RIDE_SIM_FROM.lat + (RIDE_SIM_TO.lat - RIDE_SIM_FROM.lat) * rideWatch.simT,
            RIDE_SIM_FROM.lng + (RIDE_SIM_TO.lng - RIDE_SIM_FROM.lng) * rideWatch.simT);
        };
        step();
        rideWatch.timer = setInterval(step, 2000);
      } else if (navigator.geolocation) {
        var onPos = function (pos) {
          var now = Date.now();
          if (now - rideWatch.lastPing < 8000) return; // nejvýš 1 ping za 8 s
          rideWatch.lastPing = now;
          pushPing(orderId, pos.coords.latitude, pos.coords.longitude);
        };
        navigator.geolocation.getCurrentPosition(onPos, function () {}, { enableHighAccuracy: true });
        rideWatch.watchId = navigator.geolocation.watchPosition(onPos, function () {}, { enableHighAccuracy: true, maximumAge: 10000 });
      } else {
        alert("Telefon neposkytuje polohu (GPS), sdílení polohy nejde zapnout.");
      }
      refreshAll();
    }).catch(driverErr);
  }
  function stopRide(orderId) {
    if (rideWatch.orderId === orderId) stopRideWatch();
    DB.employeeStopRide(orderId).then(function () { refreshAll(); refreshTracking(false); }).catch(driverErr);
  }
  function finishOrder(orderId) {
    DB.employeeFinishOrder(orderId).then(function () {
      if (rideWatch.orderId === orderId) stopRideWatch();
      alert("Zakázka je označená jako hotová. Sdílení polohy se vypnulo.");
      refreshAll(); refreshTracking(false);
    }).catch(driverErr);
  }

  // ---------- Pohled zaměstnance ----------
  function empOrderCardHtml(o, b, photos) {
    var h = "<div class=\"emp-card\">";
    h += "<h3>" + esc(o.customer_name || "Zákazník") + "</h3>";
    h += "<div class=\"emp-meta\">";
    if (b) h += "<div><span>Termín:</span> <b>" + fmtDate(b.booking_date) + "</b> · předpokládaný příjezd " + esc(windowOf(b)) + "</div>";
    h += "<div><span>Adresa:</span> " + esc(o.customer_address || "—") + (o.floor ? " · patro " + esc(o.floor) : "") + (o.elevator === true ? " · výtah: ano" : (o.elevator === false ? " · výtah: ne" : "")) + "</div>";
    if (o.customer_phone) h += "<div><span>Telefon:</span> <a href=\"tel:" + esc(String(o.customer_phone).replace(/\s/g, "")) + "\">" + esc(o.customer_phone) + "</a></div>";
    h += "<div><span>Služby:</span> " + esc((o.items || []).map(function (i) { return i.qty + "× " + i.name; }).join(", ")) + "</div>";
    if (o.note) h += "<div><span>Poznámka:</span> " + esc(o.note) + "</div>";
    h += "<div><span>Stav práce:</span> <b>" + esc(WORK_STATUS_LABELS[o.work_status] || o.work_status || "Nová") + "</b></div>";
    h += "</div>";
    h += "<div class=\"ord-flow\">" + driverControlsHtml(o, photos || []) + "</div>";
    h += "</div>";
    return h;
  }
  function renderEmployee() {
    var sec = $("zamestnanec"); if (!sec) return;
    if (!state.user || !isEmployeeUser(state.user)) { sec.style.display = "none"; return; }
    sec.style.display = "";
    DB.myAssignedOrders(state.user.id).then(function (res) {
      var wrap = $("empOrders"); if (!wrap) return;
      var byOrder = {};
      res.bookings.forEach(function (b) { if (b.order_id) byOrder[b.order_id] = b; });
      if (!res.orders.length) { wrap.innerHTML = "<p style=\"color:var(--muted)\">Zatím nemáte přiřazenou žádnou zakázku.</p>"; return; }
      Promise.all(res.orders.map(function (o) { return DB.orderPhotos(o.id).catch(function () { return []; }); })).then(function (allPhotos) {
        wrap.innerHTML = res.orders.map(function (o, i) { return empOrderCardHtml(o, byOrder[o.id], allPhotos[i]); }).join("");
        bindDriverControls(wrap);
      });
    }).catch(function () {});
  }

  // ---------- Mapa (Leaflet / OpenStreetMap, bez API klíčů) ----------
  function showOnMap(elId, lat, lng, holder) {
    var el = $(elId); if (!el || !window.L) return;
    if (!holder.map) {
      holder.map = window.L.map(elId).setView([lat, lng], 14);
      window.L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(holder.map);
      holder.marker = window.L.marker([lat, lng]).addTo(holder.map);
    } else {
      holder.marker.setLatLng([lat, lng]);
      holder.map.setView([lat, lng]);
      setTimeout(function () { if (holder.map) holder.map.invalidateSize(); }, 80);
    }
  }

  // ---------- Sledovací stránka pro zákazníka (?sledovat=<token>) ----------
  // Bez přihlášení; platný je jen token konkrétní zakázky. Poloha se
  // ukazuje JEN při aktivní jízdě této zakázky – jinak stránka říká
  // „Zatím nejsme na cestě" a žádnou polohu (ani starou) neukáže.
  var trackState = { token: null, timer: null, map: null, marker: null };
  function openTracking(token) {
    var sec = $("sledovani"); if (!sec) return;
    sec.style.display = "";
    trackState.token = String(token || "").trim();
    refreshTracking(true);
    if (trackState.timer) clearInterval(trackState.timer);
    trackState.timer = setInterval(function () { refreshTracking(false); }, 15000);
    sec.scrollIntoView({ behavior: "smooth" });
  }
  function refreshTracking(first) {
    if (!trackState.token) return;
    DB.trackByToken(trackState.token).then(function (r) {
      var st = $("trackStatus"), pos = $("trackPos"), wrap = $("trackMapWrap");
      if (!st) return;
      if (!r || !r.found) {
        st.textContent = "Tento odkaz není platný. Zkontrolujte prosím odkaz, který jsme vám poslali, nebo nám zavolejte na 792 256 515.";
        if (pos) pos.textContent = "";
        if (wrap) wrap.style.display = "none";
        if (trackState.timer) { clearInterval(trackState.timer); trackState.timer = null; }
        return;
      }
      var when = r.booking_date ? (" Příjezd je naplánovaný na " + fmtDate(r.booking_date) + (r.arrival_window ? ", okno " + esc(r.arrival_window) : "") + ".") : "";
      if (r.cancelled) {
        st.textContent = "Tato zakázka byla zrušena. Kdybyste potřebovali nový termín, zavolejte nám prosím.";
        if (pos) pos.textContent = ""; if (wrap) wrap.style.display = "none";
      } else if (r.work_status === "hotovo") {
        st.textContent = "Hotovo – čištění je dokončené. Děkujeme a těšíme se na příště!";
        if (pos) pos.textContent = ""; if (wrap) wrap.style.display = "none";
      } else if (r.ride_active && r.lat != null && r.lng != null) {
        st.textContent = "Jsme na cestě k vám." + when;
        if (wrap) wrap.style.display = "";
        if (pos) pos.textContent = "Pracovník je na cestě právě k vám. Poslední poloha: " + fmtDateTime(r.ping_at) + ".";
        showOnMap("trackMap", r.lat, r.lng, trackState);
      } else if (r.ride_active) {
        st.textContent = "Jsme na cestě k vám – poloha se tu za chvíli objeví." + when;
        if (pos) pos.textContent = ""; if (wrap) wrap.style.display = "none";
      } else {
        st.textContent = "Zatím nejsme na cestě." + when + " Jakmile k vám vyrazíme, uvidíte tu naši polohu na mapě.";
        if (pos) pos.textContent = ""; if (wrap) wrap.style.display = "none";
      }
    }).catch(function () {});
  }
  window.MKTracking = { open: openTracking, refresh: function () { refreshTracking(false); } };
  // Přímý vstup na DB akci dokončení (testy ověřují tvrdé odmítnutí
  // bez 2+2 fotek i tam, kde je tlačítko v UI blokované).
  window.MKDriver = { finish: function (orderId) { return DB.employeeFinishOrder(orderId); } };

  // ---------- Admin: „Kde je" – mapa s poslední polohou pracovníka ----------
  var adminMapState = { orderId: null, timer: null, map: null, marker: null };
  function openAdminMap(orderId) {
    var m = $("mapModal"); if (m) m.style.display = "flex";
    adminMapState.orderId = orderId;
    var load = function () {
      DB.adminLatestPing(orderId).then(function (p) {
        var info = $("mapModalInfo");
        if (!p) { if (info) info.textContent = "Zatím žádná poloha – jízda buď neběží, nebo telefon ještě nic neposlal."; return; }
        if (info) info.textContent = "Poslední poloha pracovníka: " + fmtDateTime(p.created_at) + " (" + Number(p.lat).toFixed(5) + ", " + Number(p.lng).toFixed(5) + "). Obnovuje se každých 15 sekund.";
        showOnMap("adminMap", p.lat, p.lng, adminMapState);
      }).catch(function () {});
    };
    load();
    if (adminMapState.timer) clearInterval(adminMapState.timer);
    adminMapState.timer = setInterval(load, 15000);
  }
  function closeAdminMap() {
    var m = $("mapModal"); if (m) m.style.display = "none";
    if (adminMapState.timer) { clearInterval(adminMapState.timer); adminMapState.timer = null; }
    adminMapState.orderId = null;
  }

  // ---------- Administrace (jen is_admin) ----------
  function renderAdmin() {
    var sec = $("administrace"); if (!sec) return;
    if (!state.user || !state.user.is_admin) { sec.style.display = "none"; return; }
    sec.style.display = "";
    DB.adminProfiles().then(function (profiles) {
      state.profiles = profiles;
      var opts = profiles.map(function (p) { return "<option value=\"" + p.id + "\">" + esc(p.full_name || p.email) + " (" + esc(p.email) + ")</option>"; }).join("");
      $("refReferrer").innerHTML = opts; $("refReferred").innerHTML = opts; $("moCustomer").innerHTML = opts;
      refreshRefReviewState();
      return DB.adminAllLedger();
    }).then(function () {
      return DB.adminRecent();
    }).then(function (r) {
      var names = {}; state.profiles.forEach(function (p) { names[p.id] = p.full_name || p.email; });
      DB.adminInvoices().then(function (invoices) {
        // Přehled faktur (sekce Faktury): plný seznam do cache,
        // tabulka se překreslí podle aktuálních filtrů.
        adminInvoicesCache = invoices || [];
        renderAdminInvoices();
        // Přehled prodaných poukazů: původní hodnota, vyčerpáno
        // a zůstatek na kódu (zůstatkový model, schema-14).
        DB.adminVouchers().then(function (vouchers) {
          var lv = $("adminVouchers"); if (!lv) return;
          lv.innerHTML = (vouchers || []).length ? vouchers.map(function (v) {
            return "<li><b>" + esc(v.code) + "</b> · hodnota " + fmt(v.value_czk) + " · vyčerpáno " + fmt(voucherDrawn(v)) + " · <b>zbývá " + fmt(voucherRemaining(v)) + "</b> · " + esc(VOUCHER_STATUS_LABELS[v.status] || v.status) + " · platí do " + fmtDate(v.expires_at) + (v.buyer_email ? " · " + esc(v.buyer_email) : "") + "</li>";
          }).join("") : "<li>Zatím žádné prodané poukazy.</li>";
        }).catch(function () {});
        var invByOrder = {}; (invoices || []).forEach(function (i) { (invByOrder[i.order_id] = invByOrder[i.order_id] || []).push(i); });
        // Zjednodušený detail zakázky (Milan 20. 12. 2026): hlavička,
        // krokový „Průběh zakázky" a pod ním sbalené rozbalovací
        // části Položky a cena / Faktury / Podrobnosti. Jen struktura
        // pohledu – všechny bloky i data-* háčky zůstávají stejné.
        $("adminOrders").innerHTML = r.orders.length ? r.orders.map(function (o) {
          var extrasForm = "<div style=\"margin:4px 0\"><b>Příplatky na místě:</b> <input type=\"text\" data-extra-desc=\"" + o.id + "\" placeholder=\"Popis (např. silné znečištění)\" style=\"max-width:220px\"> <input type=\"number\" min=\"1\" step=\"1\" data-extra-amount=\"" + o.id + "\" placeholder=\"Kč\" style=\"width:90px\"> <button type=\"button\" class=\"mini-btn\" data-extra-add=\"" + o.id + "\">Přidat příplatek</button></div>";
          var steamLine = "<label class=\"steam-line\"><input type=\"checkbox\" data-steamfree=\"" + o.id + "\"" + (o.steam_free_applied ? " checked" : "") + "><span>Pára zdarma využita (zákazníkovi se do úspor připočte " + fmt(STEAM_FREE_CZK) + ")</span></label>";
          var flow = adminOrderExtraHtml(o, state.profiles);
          var h = "<li class=\"ord-card\">";
          h += "<div class=\"ord-head\"><div class=\"ord-head-main\">" + fmtDate(o.created_at) + " – " + esc(names[o.user_id] || "?") + "</div><div class=\"ord-head-meta\">" + esc(CREDIT_RULES.CHANNEL_LABELS[o.channel] || o.channel) + " · " + fmt(o.total_czk) + (o.credit_used_czk ? " · kredit −" + fmt(o.credit_used_czk) : "") + " · " + esc(ORDER_STATUS_LABELS[o.payment_status] || o.payment_status) + payMethodNote(o) + "</div></div>";
          if (flow) h += "<div class=\"ord-flow\">" + flow + "</div>";
          h += "<details class=\"ord-sec\"><summary>Položky a cena</summary><div class=\"ord-sec-body\">" + orderBreakdownHtml(o) + extrasForm + steamLine + "</div></details>";
          h += "<details class=\"ord-sec\"><summary>Faktury</summary><div class=\"ord-sec-body\">" + invoiceHtml(o, invByOrder[o.id]) + orderAdminActionsHtml(o) + "</div></details>";
          var detailsHtml = adminOrderDetailsHtml(o, state.profiles);
          if (detailsHtml) h += "<details class=\"ord-sec\"><summary>Podrobnosti</summary><div class=\"ord-sec-body\">" + detailsHtml + "</div></details>";
          h += "</li>";
          return h;
        }).join("") : "<li>Zatím žádné objednávky.</li>";
        document.querySelectorAll("[data-steamfree]").forEach(function (cb) {
          cb.addEventListener("change", function () { DB.adminSetSteamFree(cb.dataset.steamfree, cb.checked).then(refreshAll).catch(function (e) { alert("Nepodařilo se uložit: " + e.message); }); });
        });
        document.querySelectorAll("[data-extra-add]").forEach(function (btn) {
          btn.addEventListener("click", function () {
            var oid = btn.getAttribute("data-extra-add");
            var descEl = document.querySelector("[data-extra-desc=\"" + oid + "\"]");
            var amtEl = document.querySelector("[data-extra-amount=\"" + oid + "\"]");
            var desc = descEl ? descEl.value.trim() : "";
            var amount = amtEl ? Math.round(Number(amtEl.value) || 0) : 0;
            if (!desc || !(amount > 0)) { alert("Vyplňte popis příplatku a částku v Kč."); return; }
            DB.adminAddExtra(oid, desc, amount).then(refreshAll).catch(function (e) { alert("Příplatek se nepodařilo přidat: " + e.message); });
          });
        });
        document.querySelectorAll("[data-extra-remove]").forEach(function (btn) {
          btn.addEventListener("click", function () {
            var parts = btn.getAttribute("data-extra-remove").split(":");
            DB.adminRemoveExtra(parts[0], parts[1]).then(refreshAll).catch(function (e) { alert("Příplatek se nepodařilo odebrat: " + e.message); });
          });
        });
        document.querySelectorAll("[data-invoice-create]").forEach(function (btn) {
          btn.addEventListener("click", function () { DB.adminCreateInvoice(btn.getAttribute("data-invoice-create")).then(refreshAll).catch(function (e) { alert("Fakturu se nepodařilo vystavit: " + e.message); }); });
        });
        document.querySelectorAll("[data-invoice-send]").forEach(function (btn) {
          btn.addEventListener("click", function () { DB.adminSendInvoice(btn.getAttribute("data-invoice-send")).then(refreshAll).catch(function (e) { alert("Fakturu se nepodařilo odeslat: " + e.message); }); });
        });
        document.querySelectorAll("[data-invoice-extras]").forEach(function (btn) {
          btn.addEventListener("click", function () { DB.adminCreateExtrasInvoice(btn.getAttribute("data-invoice-extras")).then(refreshAll).catch(function (e) { alert("Fakturu za příplatky se nepodařilo vystavit: " + e.message); }); });
        });
        document.querySelectorAll("[data-order-paid]").forEach(function (btn) {
          btn.addEventListener("click", function () { DB.adminMarkOrderPaid(btn.getAttribute("data-order-paid")).then(refreshAll).catch(function (e) { alert("Objednávku se nepodařilo označit jako zaplacenou: " + e.message); }); });
        });
        document.querySelectorAll("[data-order-cancel]").forEach(function (btn) {
          btn.addEventListener("click", function () {
            if (!window.confirm("Opravdu zrušit tuto objednávku? Uplatněný kredit i dárkový poukaz se zákazníkovi vrátí a rezervace se zruší.")) return;
            DB.adminCancelOrder(btn.getAttribute("data-order-cancel")).then(refreshAll).catch(function (e) { alert("Objednávku se nepodařilo zrušit: " + e.message); });
          });
        });
        // Řidič zakázky (schema-12): přiřazení, kopírování sledovacího
        // odkazu, mapa „Kde je" a doplnění fotek + vlastního řidičského
        // ovládání Milana u jeho zakázek.
        document.querySelectorAll("[data-assign]").forEach(function (sel) {
          sel.addEventListener("change", function () { DB.adminAssignOrder(sel.getAttribute("data-assign"), sel.value || null).then(refreshAll).catch(function (e) { alert("Přiřazení se nepodařilo uložit: " + e.message); }); });
        });
        document.querySelectorAll("[data-track-copy]").forEach(function (btn) {
          btn.addEventListener("click", function () {
            var url = "https://mkfresh.cz/?sledovat=" + btn.getAttribute("data-track-copy");
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).catch(function () {});
            alert("Odkaz pro zákazníka: " + url);
          });
        });
        document.querySelectorAll("[data-emp-map]").forEach(function (btn) {
          btn.addEventListener("click", function () { openAdminMap(btn.getAttribute("data-emp-map")); });
        });
        r.orders.forEach(function (o) {
          DB.orderPhotos(o.id).then(function (photos) {
            var z = document.querySelector("[data-adminphotos=\"" + o.id + "\"]");
            if (z && photos.length) z.innerHTML = "<div style=\"margin:4px 0\"><b>Fotky před/po:</b></div><div class=\"photo-thumbs\">" + photos.map(function (p) { return "<img data-photo-kind=\"" + p.kind + "\" src=\"" + esc(p.img) + "\" alt=\"Fotka " + (p.kind === "pred" ? "před" : "po") + " u zakázky\" title=\"" + (p.kind === "pred" ? "Před" : "Po") + "\">"; }).join("") + "</div>";
            var dz = document.querySelector("[data-driverzone-admin=\"" + o.id + "\"]");
            if (dz) { dz.innerHTML = driverControlsHtml(o, photos); bindDriverControls(dz); }
          }).catch(function () {});
          if (o.ride_active) {
            DB.adminLatestPing(o.id).then(function (p) {
              var s = document.querySelector("[data-lastping=\"" + o.id + "\"]");
              if (s && p) s.textContent = "poslední poloha " + fmtDateTime(p.created_at);
            }).catch(function () {});
          }
        });
      }).catch(function () {});
      // Screenshoty recenzí k ověření (jeden pohled: kdo, kdy, náhled, stav).
      DB.adminReviewProofs().then(function (proofs) {
        var ul = $("adminProofs"); if (!ul) return;
        ul.innerHTML = proofs.length ? proofs.map(function (p) {
          return "<li><b>" + esc(names[p.user_id] || "?") + "</b> · " + fmtDate(p.created_at) + " · stav: " + (p.status === "overeno" ? "ověřeno" : "čeká na ověření") + (p.img ? "<img class=\"proof-thumb\" src=\"" + esc(p.img) + "\" alt=\"Screenshot recenze zákazníka\">" : "") + "</li>";
        }).join("") : "<li>Zatím žádné nahrané screenshoty.</li>";
      }).catch(function () {});
      // Nedokončené košíky: komu už připomínka odešla, komu se chystá
      // (košík leží přes ABANDONED_HOURS hodin bez změny) a co je zatím
      // čerstvé. V ukázkovém režimu se připomínka jen vyhodnocuje –
      // skutečné odeslání dělá v ostrém provozu Edge Function.
      DB.adminCarts().then(function (carts) {
        var ul = $("adminCarts"); if (!ul) return;
        var now = new Date();
        var list = (carts || []).filter(function (c) { return c.items && c.items.length; });
        ul.innerHTML = list.length ? list.map(function (c) {
          var who = esc((c.user_id && names[c.user_id]) || c.email || "?");
          var itemsTxt = c.items.map(function (i) { return i.qty + "× " + i.name; }).join(", ");
          var status = c.reminder_sent_at
            ? "připomínka odeslána " + fmtDateTime(c.reminder_sent_at)
            : (cartReminderDue(c, now)
              ? "<b>připomínka k odeslání</b> (bez změny už přes " + ABANDONED_HOURS + " hodin)"
              : "zatím čerstvý – připomínka se pošle po " + ABANDONED_HOURS + " hodinách nečinnosti");
          return "<li><b>" + who + "</b> · " + esc(itemsTxt) + " · celkem " + fmt(c.total_czk || 0) + " · poslední změna " + fmtDateTime(c.updated_at) + " · " + status + "</li>";
        }).join("") : "<li>Žádné nedokončené košíky.</li>";
      }).catch(function () {});
      $("adminBookings").innerHTML = r.bookings.length ? r.bookings.map(function (b) { return "<li><b>" + fmtDate(b.booking_date) + "</b> příjezd " + esc(windowOf(b)) + ", předpokládaný konec práce cca " + estEnd(b) + " – " + esc(names[b.user_id] || "?") + " (" + esc(b.status) + ")</li>"; }).join("") : "<li>Zatím žádné rezervace.</li>";
      renderBlockedAdmin();
    }).catch(function () {});
  }
  function renderBlockedAdmin() {
    var ul = $("blockedList"); if (!ul) return;
    ul.innerHTML = state.blocked.length ? state.blocked.slice().sort(function (a, b) { return a.date < b.date ? -1 : 1; }).map(function (b) {
      return "<li><b>" + fmtDate(b.date) + "</b> " + esc(b.note || "") + " <button type=\"button\" class=\"mini-btn\" data-unblock=\"" + b.date + "\">Zrušit blokaci</button></li>";
    }).join("") : "<li>Žádná blokovaná data.</li>";
    ul.querySelectorAll("[data-unblock]").forEach(function (btn) {
      btn.addEventListener("click", function () { DB.adminRemoveBlocked(btn.dataset.unblock).then(refreshAll); });
    });
  }

  // Pravidlo jedné recenze (Milan 20. 12. 2026): když už má vybraný
  // doporučující ověřenou recenzi z dřívějška, podmínka recenze je
  // splněná sama – zaškrtávátko se předvyplní (a zamkne) a ukáže se
  // poznámka. Když ověřenou recenzi nemá, musí ji Milan zaškrtnout
  // ručně (po kontrole) jako dosud.
  function refreshRefReviewState() {
    var cb = $("refReview"), note = $("refReviewNote"), sel = $("refReferrer");
    if (!cb || !sel) return;
    var referrer = sel.value;
    if (!referrer) { if (note) note.style.display = "none"; return; }
    DB.referrerHasVerifiedReview(referrer).then(function (has) {
      if (sel.value !== referrer) return; // mezitím jiný výběr
      if (has) {
        cb.checked = true; cb.disabled = true;
        if (note) note.style.display = "";
      } else {
        cb.checked = false; cb.disabled = false;
        if (note) note.style.display = "none";
      }
    }).catch(function () {});
  }

  function adminConfirmReferral() {
    var referrer = $("refReferrer").value, referred = $("refReferred").value;
    if (!referrer || !referred || referrer === referred) { alert("Vyberte dva různé zákazníky."); return; }
    if (!$("refCleaning").checked) { alert("Odměnu lze připsat, až když proběhne první čištění nového zákazníka."); return; }
    // Recenze stačí jednou: když ji doporučující ještě nemá ověřenou
    // z dřívějška, musí být zaškrtnutá teď (po Milanově kontrole).
    // První odměna bez jakékoli ověřené recenze připsat nejde.
    var reviewChecked = $("refReview").checked;
    DB.referrerHasVerifiedReview(referrer).then(function (hasReview) {
      if (!reviewChecked && !hasReview) {
        alert("Odměnu lze připsat, jen když má doporučující napsanou recenzi na Firmy.cz. Recenze stačí jednou – když už ji dřív napsal a je ověřená, započítá se automaticky a zaškrtávátko se samo předvyplní.");
        return null;
      }
      return DB.adminConfirmReferral(referrer, referred);
    }).then(function (res) {
      if (!res) return;
      alert("Hotovo: oběma zákazníkům připsáno " + fmt(CREDIT_RULES.REWARD_CZK) + " (platnost 12 měsíců) + parní dezinfekce sedačky zdarma pro oba.");
      refreshAll();
    }).catch(function (e) { alert("Nepodařilo se: " + e.message); });
  }

  function adminManualOrder() {
    var userId = $("moCustomer").value;
    var channel = $("moChannel").value;
    var desc = $("moItems").value.trim();
    var total = parseInt($("moTotal").value, 10) || 0;
    var creditWanted = parseInt($("moCredit").value, 10) || 0;
    if (!userId || !desc || total <= 0) { alert("Vyplňte zákazníka, popis a celkovou cenu."); return; }
    DB.myLedger(userId).then(function (ledger) {
      var bal = creditBalance(ledger);
      // U ruční objednávky se položky nerozepisují, takže základ
      // stropu i podlahy je celková cena (jako by byla celá způsobilá
      // částí čištění tepovačem) – platí strop 50 % a pravidlo, že
      // za čištění musí zůstat zaplaceno aspoň 1 000 Kč. Způsobilost
      // konkrétních služeb posuzuje Milan podle popisu.
      var credit = Math.max(0, Math.min(creditWanted, maxCreditForOrder(bal, total)));
      if (creditWanted > credit) alert("Kredit upraven na " + fmt(credit) + " – víc nejde (zůstatek zákazníka, strop 50 % ceny a za čištění musí zůstat zaplaceno aspoň 1 000 Kč).");
      // Kontaktní údaje se do přímé objednávky předvyplní z profilu
      // zákazníka (adresa = místo čištění z jeho registrace).
      var prof = state.profiles.filter(function (p) { return p.id === userId; })[0] || {};
      var order = {
        user_id: userId, channel: channel, items: [{ name: desc, qty: 1, unit_price_czk: total, total_czk: total }],
        total_czk: total, credit_used_czk: credit, amount_due_czk: total - credit, payment_status: "zapsano_milanem",
        customer_name: prof.full_name || null, customer_address: profileAddressText(prof) || null, customer_phone: prof.phone || null
      };
      return DB.createOrder(order, null);
    }).then(function () { alert("Přímá objednávka zapsána."); refreshAll(); }).catch(function (e) { alert("Nepodařilo se: " + e.message); });
  }

  // ---------- Auth modal ----------
  // Když zákazník u košíku zvolí „Objednat s účtem" a není přihlášený,
  // po úspěšném přihlášení/registraci se má vrátit ke košíku v
  // kalkulačce (košík se mezitím neztratí – je uložený).
  var afterAuthReturn = false;
  function returnToCartAfterAuth() {
    if (!afterAuthReturn) return;
    afterAuthReturn = false;
    var target = $("cartBox") || $("kalkulacka");
    if (target) target.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  function setAuthTab(name) {
    document.querySelectorAll(".auth-tab").forEach(function (x) { x.classList.toggle("active", x.dataset.atab === name); });
    var lf = $("authFormLogin"), rf = $("authFormRegister");
    if (lf) lf.style.display = name === "login" ? "" : "none";
    if (rf) rf.style.display = name === "register" ? "" : "none";
    authError("");
  }
  function openAuth(tab) { if (tab) setAuthTab(tab); var m = $("authModal"); if (m) { m.style.display = "flex"; } }
  function closeAuth() { var m = $("authModal"); if (m) { m.style.display = "none"; } }
  function authError(text) { var e = $("authError"); if (e) { e.textContent = text || ""; e.style.display = text ? "block" : "none"; } }

  // ---------- Modál pravidel z karty doporučení ----------
  // Úplná pravidla odměny jsou napsaná přímo v modálu (#refRulesList
  // v index.html / fragment-modal.html) – tlačítko „Jak to funguje"
  // v kartě doporučení modál jen otevře.
  function openRefModal() { var m = $("refModal"); if (m) { m.style.display = "flex"; } }
  // ---------- Modál ceníku (z menu „Ceník") ----------
  function openCenik() { var m = $("cenik"); if (m) { m.style.display = "flex"; } }
  function closeCenik() { var m = $("cenik"); if (m) { m.style.display = "none"; } }
  function closeRefModal() { var m = $("refModal"); if (m) { m.style.display = "none"; } }

  // Blokace placené položky „Parní dezinfekce" pro zákazníka, který
  // má parní dezinfekci zdarma z odměny za doporučení (nevyužitý
  // nárok): tlačítko + se zablokuje a ukáže se vysvětlení u položky.
  function refreshSteamFree() {
    var apply = function (blocked) {
      state.steamFreeBlocked = blocked;
      var row = document.querySelector('.calc-row[data-name="' + STEAM_PAID_ITEM + '"]');
      if (row) {
        var inc = row.querySelector('[data-action="inc"]');
        if (inc) inc.disabled = blocked;
      }
      var note = $("steamFreeNote");
      if (note) note.style.display = blocked ? "block" : "none";
    };
    if (!state.user) { apply(false); return; }
    DB.mySteamFreeAvailable(state.user.id).then(function (avail) { apply(!!avail); }).catch(function () { apply(false); });
  }
  window.mkfSteamBlocked = function () { return !!state.steamFreeBlocked; };

  function refreshAll() {
    DB.blockedDates().then(function (rows) { state.blocked = rows; renderBlockedAdmin(); validateBooking(false); }).catch(function () {});
    DB.sessionUser().then(function (u) {
      state.user = u;
      var btn = $("accountBtn");
      if (btn) btn.textContent = u ? ("Můj účet · " + (u.full_name ? u.full_name.split(" ")[0] : u.email)) : "Přihlásit se";
      if (!u) { state.ledger = []; state.balance = 0; renderProfile(); renderAdmin(); renderEmployee(); renderCart(); refreshSteamFree(); return null; }
      return DB.myLedger(u.id).then(function (ledger) {
        state.ledger = ledger; state.balance = creditBalance(ledger);
        prefillCalcFromProfile(); // jméno/adresa/telefon z profilu do kalkulačky
        renderProfile(); renderAdmin(); renderEmployee(); renderCart(); refreshSteamFree();
      });
    }).catch(function () {});
  }

  // ---------- Init ----------
  document.addEventListener("DOMContentLoaded", function () {
    if (DEMO) { ["demoBanner", "demoHint"].forEach(function (id) { var b = $(id); if (b) b.style.display = "block"; }); }
    renderTimeOptions();
    var btn = $("accountBtn");
    if (btn) btn.addEventListener("click", function () { if (state.user) { var t = isEmployeeUser(state.user) ? $("zamestnanec") : $("muj-ucet"); if (t) t.scrollIntoView({ behavior: "smooth" }); } else openAuth(); });
    // Ukazatel košíku v hlavičce: klik otevře panel košíku (přehled
    // položek, změna množství, odebrání). Zavření panelu položky
    // nemaže – košík je uložený v prohlížeči i v databázi.
    document.querySelectorAll(".cenik-open").forEach(function (el) {
      el.addEventListener("click", function (e) { e.preventDefault(); openCenik(); });
    });
    var cenikClose = $("cenikClose"); if (cenikClose) cenikClose.addEventListener("click", closeCenik);
    var cenikModal = $("cenik"); if (cenikModal) cenikModal.addEventListener("click", function (e) { if (e.target === cenikModal) closeCenik(); });
    var cartInd = $("cartIndicator");
    if (cartInd) cartInd.addEventListener("click", openCartModal);
    var cartClose = $("cartModalClose"); if (cartClose) cartClose.addEventListener("click", closeCartModal);
    var cartModal = $("cartModal"); if (cartModal) cartModal.addEventListener("click", function (e) { if (e.target === cartModal) closeCartModal(); });
    // Volba v panelu košíku: „s účtem" (nepřihlášeného vede na
    // registraci/přihlášení a pak zpět ke košíku – košík se neztratí)
    // vs. „bez registrace" (jen přesun ke kalkulačce, kde host
    // objednávku dokončí tlačítkem bez registrace).
    var cartGoA = $("cartGoAccount");
    if (cartGoA) cartGoA.addEventListener("click", function () {
      closeCartModal();
      if (state.user) {
        var target = $("cartBox") || $("kalkulacka");
        if (target) target.scrollIntoView({ behavior: "smooth", block: "center" });
      } else { afterAuthReturn = true; openAuth("register"); }
    });
    var cartGoG = $("cartGoGuest");
    if (cartGoG) cartGoG.addEventListener("click", function () {
      closeCartModal();
      var target = $("cartBox") || $("kalkulacka");
      if (target) target.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    var cartEmailInp = $("cartEmail");
    if (cartEmailInp) cartEmailInp.addEventListener("input", persistCart);
    var closeBtn = $("authClose"); if (closeBtn) closeBtn.addEventListener("click", closeAuth);
    var modal = $("authModal"); if (modal) modal.addEventListener("click", function (e) { if (e.target === modal) closeAuth(); });
    document.querySelectorAll(".auth-tab").forEach(function (tab) {
      tab.addEventListener("click", function () { setAuthTab(tab.dataset.atab); });
    });
    // Dvě tlačítka v kartě doporučení (Milan 20. 12. 2026):
    // „Registrovat a sbírat slevy" – nepřihlášenému otevře rovnou
    // registraci, přihlášeného vezme do jeho účtu/kreditu.
    // „Jak to funguje" – otevře modál s úplnými pravidly odměny.
    var refRegBtn = $("refRegisterBtn");
    if (refRegBtn) refRegBtn.addEventListener("click", function () {
      if (state.user) { var sec = $("muj-ucet"); if (sec) sec.scrollIntoView({ behavior: "smooth" }); }
      else openAuth("register");
    });
    var refRulesBtn = $("refRulesBtn");
    if (refRulesBtn) refRulesBtn.addEventListener("click", openRefModal);
    var refClose = $("refModalClose"); if (refClose) refClose.addEventListener("click", closeRefModal);
    var refModal = $("refModal"); if (refModal) refModal.addEventListener("click", function (e) { if (e.target === refModal) closeRefModal(); });
    var refReg = $("refGoRegister"); if (refReg) refReg.addEventListener("click", function () { closeRefModal(); openAuth("register"); });
    var refLogin = $("refGoLogin"); if (refLogin) refLogin.addEventListener("click", function () { closeRefModal(); openAuth("login"); });
    $("loginSubmit").addEventListener("click", function () {
      authError("");
      DB.signIn($("loginEmail").value.trim(), $("loginPass").value).then(function () { closeAuth(); refreshAll(); returnToCartAfterAuth(); }).catch(function (e) { authError(e.message); });
    });
    $("registerSubmit").addEventListener("click", function () {
      authError("");
      var refMsg = $("regRefCodeMsg");
      if (refMsg) { refMsg.textContent = ""; refMsg.classList.remove("show"); }
      var name = $("regName").value.trim(), email = $("regEmail").value.trim(), phone = $("regPhone").value.trim(),
        street = $("regStreet").value.trim(), city = $("regCity").value.trim(), zip = $("regZip").value.trim(),
        pass = $("regPass").value, refCode = normalizeRefCode($("regRefCode").value);
      // Telefon a adresa (místo čištění) jsou nově povinné – bez nich
      // registrace neprojde.
      if (!name || !email || !phone || !street || !city || !zip || pass.length < 6) {
        authError("Vyplňte prosím jméno, e-mail, telefon, adresu (ulice a číslo, obec i PSČ) a heslo aspoň 6 znaků.");
        return;
      }
      DB.signUp(email, pass, name, phone, { street: street, city: city, zip: zip }, refCode).then(function (res) {
        var ref = (res && res.referral) || { status: "none" };
        if (ref.status === "unknown" && refMsg) {
          // Neznámý kód: hláška u pole + registrace přesto proběhla.
          refMsg.textContent = "Kód doporučení „" + refCode + "“ jsme nenašli – účet je i tak vytvořený, jen se doporučení nezapsalo. Zkontrolujte prosím kód u toho, kdo vám ho dal; kdyžtak mi stačí i jeho jméno v poznámce objednávky.";
          refMsg.classList.add("show");
        }
        closeAuth(); refreshAll(); returnToCartAfterAuth();
        var msg = DEMO ? "Účet vytvořen (ukázkový režim)." : "Účet vytvořen. Pokud přijde potvrzovací e-mail, klikněte prosím na odkaz v něm.";
        msg += "\n\nJako nový zákazník máte u nás uvítací kredit " + fmt(WELCOME_CZK) + " – použijete ho hned u první objednávky. Kredit jde použít jen na čištění tepovačem. Při využití kreditu se cena zastaví u 1 000 Kč – to je minimální cena zakázky a zbytek kreditu vám zůstane na příště. Když napíšete recenzi na Firmy.cz a doporučíte nás známému, dostanete dalších 200 Kč a k tomu parní dezinfekci sedačky zdarma na další objednávku. Recenzi stačí napsat jednou – pak už jen doporučujete a sbíráte kredity.";
        if (ref.status === "linked") msg += "\n\nDoporučení je zapsané" + (ref.referrer_name ? " (doporučil vás " + ref.referrer_name + ")" : "") + " – po vašem prvním čištění dostanete odměnu oba.";
        if (ref.status === "unknown") msg += "\n\nPozor: kód doporučení „" + refCode + "“ jsme nenašli, takže se doporučení nezapsalo. Zkontrolujte ho prosím u toho, kdo vám ho dal.";
        alert(msg);
      }).catch(function (e) { authError(e.message); });
    });
    var logout = $("logoutBtn"); if (logout) logout.addEventListener("click", function () { DB.signOut().then(refreshAll); });
    var empLogout = $("empLogoutBtn"); if (empLogout) empLogout.addEventListener("click", function () { DB.signOut().then(refreshAll); });
    var mapClose = $("mapModalClose"); if (mapClose) mapClose.addEventListener("click", closeAdminMap);
    var mapModal = $("mapModal"); if (mapModal) mapModal.addEventListener("click", function (e) { if (e.target === mapModal) closeAdminMap(); });
    // PWA: registrace service workeru (instalace „Přidat na plochu").
    // Běží jen v prohlížeči, který SW umí; jinde se tiše přeskočí.
    window.__mkfPwa = { supported: ("serviceWorker" in navigator), attempted: true };
    if (window.__mkfPwa.supported) {
      try { navigator.serviceWorker.register("sw.js").catch(function () {}); } catch (e) {}
    }
    // Sledovací odkaz zákazníka: ?sledovat=<token> otevře sledovací
    // sekci (funguje i bez přihlášení, v obou režimech).
    try {
      var trackParam = new URLSearchParams(window.location.search).get("sledovat");
      if (trackParam) openTracking(trackParam);
    } catch (e) {}
    var chk = $("useCredit"), amt = $("creditAmount");
    if (chk) chk.addEventListener("change", renderCart);
    if (amt) amt.addEventListener("input", renderCart);
    // Přepínač způsobu platby: po změně se hned překreslí souhrn
    // (popisek „K zaplacení kartou“ / „K zaplacení po dokončení práce“).
    document.querySelectorAll('input[name="payMethod"]').forEach(function (r) {
      r.addEventListener("change", function () { renderCart(); renderCartModal(); });
    });
    var bd = $("bookDate"), bt = $("bookTime");
    if (bd) bd.addEventListener("change", function () { validateBooking(true); loadDayBookings(); });
    if (bt) bt.addEventListener("change", function () { validateBooking(true); });
    // Volba u košíku v kalkulačce: „s účtem" – přihlášený objedná
    // rovnou (s kreditem), nepřihlášeného tlačítko vede na registraci/
    // přihlášení a po něm zpět ke košíku; „bez registrace" – hostovská
    // objednávka bez kreditu.
    var ob = $("orderBtn");
    if (ob) ob.addEventListener("click", function () {
      if (state.user) submitOrder();
      else { afterAuthReturn = true; openAuth("register"); }
    });
    var ogb = $("orderGuestBtn");
    if (ogb) ogb.addEventListener("click", submitGuestOrder);
    // Kopírování vlastního kódu doporučení v profilu.
    var copyBtn = $("copyRefCode");
    if (copyBtn) copyBtn.addEventListener("click", function () {
      var code = state.user && state.user.referral_code;
      var m = $("copyRefMsg");
      if (!code) return;
      var done = function () { if (m) m.textContent = "Kód " + code + " máte zkopírovaný – pošlete ho známým, které chcete doporučit."; };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(code).then(done).catch(done);
      else done();
    });
    // Uložení úprav telefonu a adresy čištění v profilu.
    var pcs = $("profContactSave");
    if (pcs) pcs.addEventListener("click", function () {
      if (!state.user) return;
      var data = {
        phone: $("profEditPhone").value.trim(), street: $("profEditStreet").value.trim(),
        city: $("profEditCity").value.trim(), zip: $("profEditZip").value.trim()
      };
      var m = $("profContactMsg");
      if (!data.phone || !data.street || !data.city || !data.zip) { if (m) m.textContent = "Vyplňte prosím telefon i celou adresu (ulice a číslo, obec, PSČ)."; return; }
      DB.updateProfile(state.user.id, data).then(function () {
        if (m) m.textContent = "Uloženo. Údaje se vám předvyplní do další objednávky.";
        refreshAll();
      }).catch(function (e) { if (m) m.textContent = "Uložení se nepovedlo: " + e.message; });
    });
    var rc = $("refConfirmBtn"); if (rc) rc.addEventListener("click", adminConfirmReferral);
    var rsel = $("refReferrer"); if (rsel) rsel.addEventListener("change", refreshRefReviewState);
    var mo = $("moSubmit"); if (mo) mo.addEventListener("click", adminManualOrder);
    // Přehled faktur: filtry překreslí tabulku hned při psaní/změně,
    // export stáhne CSV zobrazeného výběru.
    ["invFilterFrom", "invFilterTo", "invFilterName", "invFilterMin", "invFilterMax", "invFilterKind", "invFilterStatus"].forEach(function (id) {
      var el = $(id); if (el) { el.addEventListener("input", renderAdminInvoices); el.addEventListener("change", renderAdminInvoices); }
    });
    var ieb = $("invExportBtn"); if (ieb) ieb.addEventListener("click", exportInvoicesCsv);
    // Dárkové poukazy: výběr hodnoty, nákup, uplatnění kódu v košíku.
    document.querySelectorAll("[data-voucher-value]").forEach(function (b) {
      b.addEventListener("click", function () { selectVoucherValue(b.getAttribute("data-voucher-value")); });
    });
    selectVoucherValue(selectedVoucherValue);
    var vb = $("voucherBuyBtn"); if (vb) vb.addEventListener("click", buyVoucher);
    var va = $("voucherApplyBtn"); if (va) va.addEventListener("click", applyVoucher);
    // Rozdávací poukaz: uplatnění kódem v profilu zákazníka.
    var gb = $("giveawayRedeemBtn"); if (gb) gb.addEventListener("click", redeemGiveaway);
    var gi = $("giveawayCode"); if (gi) gi.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); redeemGiveaway(); } });
    var ab = $("blockedAdd"); if (ab) ab.addEventListener("click", function () {
      var d = $("blockedDate").value; if (!d) { alert("Vyberte datum."); return; }
      DB.adminAddBlocked(d, $("blockedNote").value.trim()).then(refreshAll);
    });
    // Nahrání screenshotu recenze z profilu zákazníka. V ukázkovém režimu
    // se obrázek čte jako data URL (náhled), v ostrém jde soubor do
    // Storage bucketu 'review-proofs'.
    var proofInput = $("reviewProofInput");
    if (proofInput) proofInput.addEventListener("change", function () {
      var file = proofInput.files && proofInput.files[0];
      if (!file || !state.user) return;
      var done = function () { alert("Screenshot je nahraný a čeká na ověření."); renderProfile(); };
      var fail = function (e) { alert("Nahrání se nepovedlo: " + e.message); };
      if (DEMO) {
        var reader = new FileReader();
        reader.onload = function () { DB.uploadReviewProof(state.user.id, String(reader.result)).then(done).catch(fail); };
        reader.readAsDataURL(file);
      } else {
        DB.uploadReviewProof(state.user.id, file).then(done).catch(fail);
      }
    });
    // Košík se přepočítá při každé změně kalkulačky:
    if (typeof window.updateCalc === "function") {
      var orig = window.updateCalc;
      window.updateCalc = function () { orig(); renderCart(); };
    }
    // Návrat z ostré platby dárkového poukazu (?poukaz=ok&session_
    // id=…): kód vydal až Stripe webhook po zaplacení – dohledat ho
    // přes platební funkci a ukázat kupujícímu. Jen ostrý režim;
    // v ukázce tyhle parametry nikdy nepřijdou.
    if (!DEMO) {
      var qp = new URLSearchParams(window.location.search);
      if (qp.get("poukaz") === "ok" && qp.get("session_id")) fetchVoucherAfterPayment(qp.get("session_id"), 6);
    }
    restoreCart(); // uložený košík přežije i obnovení stránky
    DB.blockedDates().then(function (rows) { state.blocked = rows; validateBooking(false); renderBlockedAdmin(); }).catch(function () {});
    refreshAll();
    renderCart();
  });
})();
