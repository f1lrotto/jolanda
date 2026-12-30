# Jolanda na Discorde: čo je nové a ako začať

30. decembra 2026 · [English guide](README.md#agent-features)

Jolanda vie overiť tvrdenie z viacerých zdrojov, pripraviť súbor, zapamätať si tvoje voľby a upozorniť ťa na zmenu. Začať môže každý člen servera. Zapájanie do bežnej debaty musí najprv povoliť správca kanála s oprávnením **Spravovať server**.

**Čo vidia ostatní?** Otázku, odpoveď, návrh zmeny, súbory aj upozornenia vidí celý kanál. Zoznam tvojich údajov a úloh cez príkazy aj potvrdenia zmien vidíš len ty. Uložený údaj sa však môže objaviť vo verejnej odpovedi. Neposielaj heslá ani citlivé údaje.

## Vyskúšaj si prvú otázku a súbor

1. Napíš `@` a zo zoznamu vyber Jolandu. Pošli `@Jolanda Aké bude zajtra počasie v Košiciach? Pošli mi predpoveď ako HTML stránku.`
2. Stiahni si prílohu. Na správe od Jolandy vyber **Odpovedať** a napíš `Pridaj zoznam vecí, ktoré si mám zbaliť.` Dostaneš nový súbor. Pôvodná príloha zostane v chate.
3. Ak chceš tabuľku, vypýtaj si Excel alebo CSV. Na text sa hodí PDF alebo Markdown, na viac súborov ZIP. Jolanda vie pripraviť aj zdrojový kód, JSON, YAML či XML. Kód nespúšťa. HTML, kód aj obsah archívu pred otvorením skontroluj.

Jolanda si na úpravy odkladá iba tvoj posledný návrh v danej konverzácii, kým nevyprší jeho platnosť. Po vypršaní zadaj obsah znova. Limit prílohy je 2 MiB, do ZIP sa zmestí najviac osem súborov bez priečinkov. Pri dlhom súbore skús kratšiu verziu.

## Ako používať príkazy

V Discorde napíš `/jolanda`, vyber príkaz a vyplň pomenované polia. Napríklad pri `/jolanda research question:Je D1 pri Višňovom otvorená? report:pdf` vyber **research**, do **question** napíš otázku a v poli **report** zvoľ **pdf**. Celý príklad nevkladaj ako obyčajnú správu.

Jolanda rozdelí otázku na dve časti, vyhľadá zdroje a porovná zistenia. Ak nemá použiteľné zdroje, nevydá verdikt. V odpovedi uvidíš aj cenu, ak ju poskytovateľ nahlásil. Kontrola môže trvať až osem minút. Ak chceš iba odpoveď v kanáli, vynechaj **report** alebo napíš `@Jolanda +research Je D1 pri Višňovom otvorená?` Na textovú prílohu zvoľ **md**.

## Aktuálna doprava na Slovensku

- `@Jolanda Koľko teraz trvá cesta autom z Trnavy do Bratislavy? Porovnaj trasy.` TomTom ponúkne najviac tri trasy s odhadom príjazdu a zdržania. Niektoré môžu viesť cez zahraničie.
- `@Jolanda Čo hlásia na D1 pri Bratislave?` Uveď aj mesto. Pri hraniciach môžu byť medzi hláseniami aj udalosti zo susednej krajiny.
- `@Jolanda Aká je premávka na Bajkalskej v Bratislave?` Rýchlosť platí len pre najbližší úsek. Ak chýbajú hlásenia, cesta nemusí byť voľná.

Použi zmienku alebo `/jolanda ask` s modelom, ktorý vie používať nástroje. Otázku aj odpoveď vidí kanál a miesta dostane TomTom, preto nezadávaj súkromné adresy. Ide o jednorazovú kontrolu. Správca zapne nástroje cez `/jolanda feature name:tools enabled:true`.

## Správy, kalendár a pripomienky

- `@Jolanda Čo dnes píšu Denník N a Aktuality o diaľniciach?` prehľadá aktuálne správy, nie celý archív.
- `@Jolanda Kto má zajtra meniny a je na Slovensku sviatok?` skontroluje slovenský kalendár.
- `@Jolanda Ukáž moje pripomienky v tomto kanáli.` Potom môžeš v odpovedi požiadať o zmenu času alebo zrušenie konkrétnej pripomienky.

**Kedy treba zmenu potvrdiť?** Ak Jolanda v chate navrhne úpravu alebo zrušenie pripomienky, zmenu pamäte či sledovania, prečítaj si návrh. Ak súhlasíš, do piatich minút v tom istom kanáli vyber `/jolanda confirm` a do poľa **id** vlož kód z návrhu. Platí raz a len pre teba. Ak nesúhlasíš, nič nerob. Priame príkazy a vytvorenie jednoduchej pripomienky platia hneď.

## Čo si má Jolanda pamätať

- `/jolanda memory action:save key:mesto value:Košice` uloží mesto pre tvoje ďalšie otázky na tomto serveri. Rovnakým kľúčom údaj prepíšeš.
- `/jolanda memory action:list` ukáže tvoje údaje. S `scope:server` uvidíš spoločné údaje servera.
- `/jolanda memory action:forget key:mesto` odstráni údaj z pamäte. Pôvodné správy a prepisy tým nezmiznú.

Údaje zostávajú uložené do vymazania. Osobná aj spoločná pamäť majú po sedem miest. Kľúč môže mať najviac 40 znakov a hodnota 240. Spoločné údaje môže meniť iba člen s oprávnením **Spravovať server**.

## Upozornenia a pravidelné súhrny

V textovom kanáli alebo kanáli oznámení zadaj `/jolanda watch objective:Uzávierky D1 pri Žiline mode:monitor hours:6 days:7`. Jolanda začne približne o dve minúty, potom bude týždeň kontrolovať správy každých šesť hodín. Výsledky pošle do toho istého kanála.

- **monitor** upozorní na zmenu. Ak sa nič nezmenilo, Jolanda môže zostať ticho.
- **digest** pripraví pravidelný súhrn. Na denný prehľad zvoľ `hours:24`.
- **once** vykoná jednu kontrolu. V poli **first** môžeš určiť začiatok najviac 30 dní dopredu vo formáte `2027-01-05T08:00:00+01:00`. Použi budúci dátum a správny časový posun.

Bez nastavenia intervalu a trvania sa kontrola opakuje raz denne počas 30 dní. Interval môže byť 1 až 168 hodín a trvanie 1 až 90 dní. Bežné kontroly využívajú rozpočet servera. Na sledovanie počasia napíš napríklad `@Jolanda Každé ráno počas týždňa skontroluj Poprad a upozorni ma, ak má byť pod −5 °C.` Potvrď návrh. Samotné kontroly predpovede používajú Open-Meteo bez AI a po splnení podmienky sa skončia.

Zadaj `/jolanda tasks action:list` v kanáli, kde si sledovanie vytvoril. Skopíruj ID úlohy. Ak je napríklad `a1b2c3d4e5`, príkaz `/jolanda tasks action:pause id:a1b2c3d4e5` ju pozastaví. Na pokračovanie vyber **resume**, na zrušenie **cancel**. Ak chceš zmeniť zadanie, úlohu zruš a vytvor novú. V každom kanáli máš päť miest.

## Nastavenie pre správcu servera

1. Skontroluj, že Jolanda vidí kanál a môže doň písať. Na prílohy potrebuje aj **Pripájať súbory**. Ak nevidíš nové príkazy, reštartuj Discord.
2. Cez `/jolanda settings` skontroluj model. Na nástroje, overovanie a sledovanie webu vyber cez `/jolanda model` napríklad **GLM 5.3 Flash**. Pri `/jolanda ask` si môže model zvoliť každý iba pre jednu odpoveď.
3. `/jolanda feature name:files` ukáže stav. S `enabled:false` funkciu na serveri vypneš, s `enabled:true` ju zapneš. Vybrať môžeš **files**, **memory**, **research**, **watches** alebo **tools**. Predvolene sú zapnuté. Vypnutie sledovania nezastaví plynutie jeho platnosti.
4. Zapájanie do debaty je **predvolene vypnuté**. Najprv povedz členom, že časť správ môže dostať AI. V konkrétnom textovom kanáli zadaj `/jolanda social enabled:true cooldown:45 limit:5`. Stav zistíš cez `/jolanda social`. Vypneš ho v rovnakom kanáli cez `/jolanda social enabled:false`.

Po zapnutí stačí začať správu oslovením `Jolanda,` aj bez označenia. Samostatne môže Jolanda občas pridať vtip alebo užitočnú poznámku. Po aspoň piatich nových správach od dvoch ľudí počká 20 až 45 sekúnd na prestávku v debate. S pravdepodobnosťou 25 % môže poslať AI najviac 12 nedávnych správ. Aj potom môže zostať ticho. Filter citlivých tém nie je neomylný.

Predvolený odstup medzi spontánnymi vstupmi je 45 minút. Na celom serveri platí najviac 30 posúdení a päť spontánnych správ za deň podľa UTC. Mesačný limit na túto funkciu je 1 USD v rámci rozpočtu servera.
