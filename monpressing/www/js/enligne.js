// MonPressing : espace client en ligne (commandes depuis la maison, suivi des habits, factures).
// Tout passe par des fonctions Supabase protégées : les clients n'accèdent qu'à leurs propres données,
// l'appli du pressing s'identifie avec un code secret gardé dans ce téléphone.
import { db } from './db.js';
import * as L from './logic.js';
import { getCloud, normalizeUrl } from './cloud.js';
import { waNumber } from './native.js';

export const PAGE_CLIENT = 'https://ori10.github.io/smart-pressing-app/monpressing/client/';
export const CRENEAUX = ['Matin (8 h – 12 h)', 'Après-midi (12 h – 16 h)', 'Soir (16 h – 19 h)'];
export const STATUTS = {
  nouvelle: ['Nouvelle', 'orange'], acceptee: ['Acceptée', 'blue'], ramassee: ['Ramassée', 'blue'],
  facturee: ['Facturée', 'green'], refusee: ['Refusée', 'red'], annulee: ['Annulée par le client', 'done'],
};

export async function getConf() { return (await db.kv('enligne')) || { secret: '', actif: false }; }
export async function setConf(c) { await db.kv('enligne', c); }
export async function nouveauSecret() {
  const c = await getConf();
  const a = crypto.getRandomValues(new Uint8Array(24));
  c.secret = [...a].map((x) => x.toString(16).padStart(2, '0')).join('');
  c.actif = false;
  await setConf(c);
  return c;
}

// Lien à donner aux clients : contient l'adresse du projet et la clé publique (jamais le secret).
export function lienClient(cloud) {
  const url = normalizeUrl(cloud.url), key = (cloud.key || '').trim();
  const m = url.match(/^https:\/\/([a-z0-9]+)\.supabase\.co$/);
  return PAGE_CLIENT + '#' + (m ? 'c=' + m[1] : 'u=' + encodeURIComponent(url)) + '~' + key;
}

async function rpc(fn, args, cloud) {
  cloud = cloud || (await getCloud());
  if (!cloud.url || !cloud.key) throw new Error('Adresse Supabase ou clé manquante.');
  const k = cloud.key.trim();
  const res = await fetch(`${normalizeUrl(cloud.url)}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: k, ...(k.startsWith('eyJ') ? { Authorization: 'Bearer ' + k } : {}), 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {}),
  });
  const t = await res.text();
  let j = null; try { j = t ? JSON.parse(t) : null; } catch (e) {}
  if (!res.ok) {
    const msg = (j && (j.message || j.hint)) || t || res.status;
    if (res.status === 404 || /Could not find the function|schema cache/i.test(msg)) throw new Error('L’espace client n’est pas encore installé dans Supabase (code SQL à coller).');
    throw new Error(String(msg).slice(0, 160));
  }
  if (j && j.erreur) throw new Error(j.erreur);
  return j;
}
const admin = async (fn, args = {}) => { const c = await getConf(); return rpc(fn, { s: c.secret, ...args }); };

// ---------- boutique publiée (prix, frais, coordonnées) ----------
export async function publierBoutique(S) {
  const arts = await L.getArticles(true);
  const logo = S.logo && S.logo.length < 90000 ? S.logo : '';
  const b = {
    nom: S.name || 'MonPressing', ville: S.city || '', telephone: S.waBusinessPhone || S.phone || '',
    frais: Number(S.deliveryFee) || 0, accueil: S.webWelcome || '', ferme: !!S.webClosed, creneaux: CRENEAUX, logo,
    articles: arts.map((a) => ({ id: a.id, nom: a.name, prix: a.price })),
  };
  await admin('mp_admin_publier', { b });
  return b;
}

// ---------- commandes reçues ----------
let vus = null;
export async function lire() {
  const r = await admin('mp_admin_lire');
  await db.kv('enligneCache', { at: L.nowIso(), ...r });
  return r;
}
export async function cache() { return (await db.kv('enligneCache')) || { commandes: [], comptes: [] }; }
export const aTraiter = (r) => (r.commandes || []).filter((c) => c.statut === 'nouvelle').length + (r.comptes || []).length;
export async function statut(id, st, message = '', facture = null) {
  await admin('mp_admin_statut', { p_id: id, p_statut: st, p_message: message, p_facture: facture });
  const c = await cache();
  for (const x of c.commandes || []) if (x.id === id) Object.assign(x, { statut: st, message, facture });
  await db.kv('enligneCache', c);
}
export const compte = (tel, action, code = '') => admin('mp_admin_compte', { p_tel: tel, p_action: action, p_code: code });

// Appelé régulièrement : relève les nouvelles commandes et publie le suivi des habits.
export async function tourner(onNouveau) {
  const c = await getConf();
  if (!c.actif || !navigator.onLine) return;
  try {
    const r = await lire();
    const ids = (r.commandes || []).filter((x) => x.statut === 'nouvelle').map((x) => x.id).concat((r.comptes || []).map((x) => 'c' + x.telephone));
    if (vus === null) vus = new Set((await db.kv('enligneVus')) || []);
    const neufs = ids.filter((i) => !vus.has(i));
    if (neufs.length) { neufs.forEach((i) => vus.add(i)); await db.kv('enligneVus', [...vus].slice(-300)); onNouveau && onNouveau(neufs.length, r); }
    await publierSuivi();
  } catch (e) { console.warn('enligne', e); }
}

// ---------- suivi des habits et factures (visible par le client une fois son compte confirmé) ----------
const ETAPE_CLIENT = ['Reçu au pressing', 'En lavage', 'Au repassage', 'Contrôle qualité', 'Prêt à retirer', 'Rendu'];
export function lignesSuivi(orders) {
  const limite = new Date(Date.now() - 120 * 864e5).toISOString();
  const out = [];
  for (const o of orders) {
    if (o.deleted || o.cancelled || !o.clientPhone) continue;
    const t = L.orderTotals(o);
    if (o.status >= L.STATUS.LIVRE && t.due <= 0 && o.createdAt < limite) continue;
    const etape = o.washMode === 'maison' && o.status === L.STATUS.COUSIN ? 1 : o.status;
    out.push({ numero: o.number, telephone: waNumber(o.clientPhone), donnees: {
      n: o.number, code: L.orderCode(o.number), date: o.createdAt, etape, statut: ETAPE_CLIENT[etape] || '',
      rendre: (L.dueDate(o) || '') && new Date(L.dueDate(o)).toISOString(), livraison: o.deliveryPlace || '',
      articles: o.items.map((i) => `${i.qty} ${i.name}`).join(', '), pieces: t.pieces,
      total: t.total, paye: t.paid + t.transferred, reste: t.due, rendu: o.status >= L.STATUS.LIVRE,
    } });
  }
  return out;
}
export async function publierSuivi(force = false) {
  const lignes = lignesSuivi(await db.all('orders'));
  const empreinte = JSON.stringify(lignes);
  if (!force && empreinte === (await db.kv('enligneSuivi'))) return false;
  await admin('mp_admin_suivi', { lignes });
  await db.kv('enligneSuivi', empreinte);
  return true;
}

// ---------- code SQL à coller une fois dans Supabase ----------
export function sql(secret) {
  return `-- MonPressing : espace client en ligne. Collez tout dans Supabase > SQL Editor > Run.
-- On peut le relancer sans risque (par exemple sur un nouveau téléphone) : les comptes et commandes sont gardés.
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.mp_reglages (id int primary key default 1, secret text not null, boutique jsonb not null default '{}', maj timestamptz default now());
create table if not exists public.mp_comptes (telephone text primary key, nom text not null, prenom text default '', sexe text default '',
  adresse text default '', quartier text default '', repere text default '', code_hash text not null, jeton text unique,
  verifie boolean default false, essais int default 0, bloque_jusqu timestamptz, cree timestamptz default now(), vu timestamptz);
create table if not exists public.mp_commandes (id bigserial primary key, cree timestamptz default now(), telephone text not null, nom text not null,
  avec_compte boolean default false, adresse text default '', quartier text default '', repere text default '', ramassage_date date,
  ramassage_creneau text default '', livraison boolean default false, articles jsonb default '[]', total_estime int default 0,
  note text default '', statut text default 'nouvelle', message text default '', facture int, maj timestamptz default now());
create table if not exists public.mp_suivi (numero int primary key, telephone text not null, donnees jsonb not null, maj timestamptz default now());
create index if not exists mp_commandes_tel on public.mp_commandes(telephone);
create index if not exists mp_suivi_tel on public.mp_suivi(telephone);
alter table public.mp_reglages enable row level security;
alter table public.mp_comptes enable row level security;
alter table public.mp_commandes enable row level security;
alter table public.mp_suivi enable row level security;
revoke all on public.mp_reglages, public.mp_comptes, public.mp_commandes, public.mp_suivi from anon, authenticated;
insert into public.mp_reglages (id, secret) values (1, '${secret}') on conflict (id) do update set secret = excluded.secret;

create or replace function public.mp_tel(t text) returns text language plpgsql immutable as $$
declare d text := regexp_replace(coalesce(t, ''), '\\D', '', 'g');
begin
  if d = '' then return ''; end if;
  if d like '00%' then d := substr(d, 3); end if;
  if d not like '229%' or length(d) <= 10 then d := '229' || d; end if;
  return d;
end $$;

create or replace function public.mp_admin_ok(s text) returns void language plpgsql security definer set search_path = public as $$
begin
  if s is null or not exists (select 1 from mp_reglages where id = 1 and secret = s) then raise exception 'Code secret du pressing incorrect : relancez l’installation depuis l’appli.'; end if;
end $$;

create or replace function public.mp_compte_de(j text) returns mp_comptes language plpgsql security definer set search_path = public as $$
declare c mp_comptes;
begin
  select * into c from mp_comptes where jeton = j and j is not null and length(j) > 20;
  if not found then raise exception 'Session expirée : reconnectez-vous.'; end if;
  return c;
end $$;

-- ===== côté client =====
create or replace function public.mp_boutique() returns jsonb language sql security definer set search_path = public as $$
  select coalesce((select boutique from mp_reglages where id = 1), '{}'::jsonb);
$$;

create or replace function public.mp_inscription(p_tel text, p_code text, p_nom text, p_prenom text default '', p_sexe text default '',
  p_adresse text default '', p_quartier text default '', p_repere text default '') returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare t text := mp_tel(p_tel); j text := encode(gen_random_bytes(24), 'hex');
begin
  if length(t) < 11 then return jsonb_build_object('erreur', 'Numéro de téléphone incomplet.'); end if;
  if coalesce(p_code, '') !~ '^[0-9]{4}$' then return jsonb_build_object('erreur', 'Le code secret doit avoir 4 chiffres.'); end if;
  if length(trim(coalesce(p_nom, ''))) < 2 then return jsonb_build_object('erreur', 'Indiquez votre nom.'); end if;
  if exists (select 1 from mp_comptes where telephone = t) then return jsonb_build_object('erreur', 'Ce numéro a déjà un compte : connectez-vous.'); end if;
  insert into mp_comptes (telephone, nom, prenom, sexe, adresse, quartier, repere, code_hash, jeton)
  values (t, left(trim(p_nom), 60), left(trim(coalesce(p_prenom, '')), 60), left(coalesce(p_sexe, ''), 1), left(coalesce(p_adresse, ''), 200),
    left(coalesce(p_quartier, ''), 80), left(coalesce(p_repere, ''), 200), crypt(p_code, gen_salt('bf')), j);
  return jsonb_build_object('jeton', j);
end $$;

create or replace function public.mp_connexion(p_tel text, p_code text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare t text := mp_tel(p_tel); c mp_comptes; j text;
begin
  select * into c from mp_comptes where telephone = t;
  if not found then return jsonb_build_object('erreur', 'Aucun compte avec ce numéro : créez votre compte.'); end if;
  if c.bloque_jusqu is not null and c.bloque_jusqu > now() then return jsonb_build_object('erreur', 'Trop d’essais : réessayez dans 15 minutes.'); end if;
  if crypt(coalesce(p_code, ''), c.code_hash) <> c.code_hash then
    update mp_comptes set essais = case when essais + 1 >= 5 then 0 else essais + 1 end,
      bloque_jusqu = case when essais + 1 >= 5 then now() + interval '15 minutes' else bloque_jusqu end where telephone = t;
    return jsonb_build_object('erreur', 'Code incorrect.');
  end if;
  j := coalesce(c.jeton, encode(gen_random_bytes(24), 'hex'));
  update mp_comptes set essais = 0, bloque_jusqu = null, jeton = j, vu = now() where telephone = t;
  return jsonb_build_object('jeton', j);
end $$;

create or replace function public.mp_espace(p_jeton text) returns jsonb language plpgsql security definer set search_path = public as $$
declare c mp_comptes := mp_compte_de(p_jeton);
begin
  update mp_comptes set vu = now() where telephone = c.telephone;
  return jsonb_build_object(
    'compte', jsonb_build_object('telephone', c.telephone, 'nom', c.nom, 'prenom', c.prenom, 'sexe', c.sexe, 'adresse', c.adresse,
      'quartier', c.quartier, 'repere', c.repere, 'verifie', c.verifie),
    'commandes', coalesce((select jsonb_agg(to_jsonb(x) order by x.id desc) from (select id, cree, adresse, quartier, ramassage_date, ramassage_creneau,
      livraison, articles, total_estime, note, statut, message, facture from mp_commandes where telephone = c.telephone order by id desc limit 30) x), '[]'),
    'suivi', case when c.verifie then coalesce((select jsonb_agg(donnees order by numero desc) from mp_suivi where telephone = c.telephone), '[]') end);
end $$;

create or replace function public.mp_maj_compte(p_jeton text, p_infos jsonb) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare c mp_comptes := mp_compte_de(p_jeton);
begin
  if length(trim(coalesce(p_infos->>'nom', c.nom))) < 2 then return jsonb_build_object('erreur', 'Indiquez votre nom.'); end if;
  update mp_comptes set nom = left(trim(coalesce(p_infos->>'nom', nom)), 60), prenom = left(trim(coalesce(p_infos->>'prenom', prenom)), 60),
    sexe = left(coalesce(p_infos->>'sexe', sexe), 1), adresse = left(coalesce(p_infos->>'adresse', adresse), 200),
    quartier = left(coalesce(p_infos->>'quartier', quartier), 80), repere = left(coalesce(p_infos->>'repere', repere), 200)
  where telephone = c.telephone;
  if p_infos ? 'code' then
    if (p_infos->>'code') !~ '^[0-9]{4}$' then return jsonb_build_object('erreur', 'Le code secret doit avoir 4 chiffres.'); end if;
    update mp_comptes set code_hash = crypt(p_infos->>'code', gen_salt('bf')) where telephone = c.telephone;
  end if;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.mp_commander(p_jeton text, p_cmd jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
declare c mp_comptes; t text; n text; b jsonb; a jsonb; art jsonb; lignes jsonb := '[]'; total int := 0; q int; nid bigint; d date;
begin
  if coalesce(p_jeton, '') <> '' then c := mp_compte_de(p_jeton); t := c.telephone; n := trim(c.nom || ' ' || coalesce(c.prenom, ''));
  else t := mp_tel(p_cmd->>'telephone'); n := left(trim(coalesce(p_cmd->>'nom', '')), 120); end if;
  select boutique into b from mp_reglages where id = 1;
  if coalesce((b->>'ferme')::boolean, false) then return jsonb_build_object('erreur', 'Le pressing ne prend pas de commandes en ligne pour le moment.'); end if;
  if length(t) < 11 then return jsonb_build_object('erreur', 'Numéro de téléphone incomplet.'); end if;
  if length(n) < 2 then return jsonb_build_object('erreur', 'Indiquez votre nom.'); end if;
  if length(trim(coalesce(p_cmd->>'adresse', ''))) < 3 then return jsonb_build_object('erreur', 'Indiquez l’adresse de ramassage.'); end if;
  if (select count(*) from mp_commandes where telephone = t and statut = 'nouvelle') >= 3 then
    return jsonb_build_object('erreur', 'Vous avez déjà 3 commandes en attente : le pressing va vous recontacter.'); end if;
  d := nullif(p_cmd->>'date', '')::date;
  if d is null or d < (now() at time zone 'Africa/Porto-Novo')::date or d > current_date + 30 then return jsonb_build_object('erreur', 'Choisissez une date de ramassage valable.'); end if;
  for a in select * from jsonb_array_elements(coalesce(p_cmd->'articles', '[]')) loop
    q := least(greatest(coalesce((a->>'qte')::int, 0), 0), 99);
    select x into art from jsonb_array_elements(b->'articles') x where (x->>'id') = (a->>'id') limit 1;
    if art is not null and q > 0 then
      lignes := lignes || jsonb_build_object('id', (art->>'id')::int, 'nom', art->>'nom', 'qte', q, 'prix', (art->>'prix')::int);
      total := total + q * (art->>'prix')::int;
    end if;
  end loop;
  if jsonb_array_length(lignes) > 60 then return jsonb_build_object('erreur', 'Trop d’articles.'); end if;
  insert into mp_commandes (telephone, nom, avec_compte, adresse, quartier, repere, ramassage_date, ramassage_creneau, livraison, articles, total_estime, note)
  values (t, n, c.telephone is not null, left(p_cmd->>'adresse', 200), left(coalesce(p_cmd->>'quartier', ''), 80), left(coalesce(p_cmd->>'repere', ''), 200),
    d, left(coalesce(p_cmd->>'creneau', ''), 40), coalesce((p_cmd->>'livraison')::boolean, false), lignes, total, left(coalesce(p_cmd->>'note', ''), 500))
  returning id into nid;
  if c.telephone is not null and coalesce((p_cmd->>'garder')::boolean, false) then
    update mp_comptes set adresse = left(p_cmd->>'adresse', 200), quartier = left(coalesce(p_cmd->>'quartier', ''), 80), repere = left(coalesce(p_cmd->>'repere', ''), 200) where telephone = t;
  end if;
  return jsonb_build_object('id', nid, 'total', total);
end $$;

create or replace function public.mp_annuler(p_jeton text, p_id bigint) returns jsonb language plpgsql security definer set search_path = public as $$
declare c mp_comptes := mp_compte_de(p_jeton);
begin
  update mp_commandes set statut = 'annulee', maj = now() where id = p_id and telephone = c.telephone and statut = 'nouvelle';
  if not found then return jsonb_build_object('erreur', 'Cette commande ne peut plus être annulée : appelez le pressing.'); end if;
  return jsonb_build_object('ok', true);
end $$;

-- ===== côté pressing (appli MonPressing, avec le code secret) =====
create or replace function public.mp_admin_publier(s text, b jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
begin perform mp_admin_ok(s); update mp_reglages set boutique = b, maj = now() where id = 1; return jsonb_build_object('ok', true); end $$;

create or replace function public.mp_admin_lire(s text) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform mp_admin_ok(s);
  return jsonb_build_object(
    'commandes', coalesce((select jsonb_agg(to_jsonb(x) order by x.id desc) from (select m.*, k.sexe from mp_commandes m left join mp_comptes k on k.telephone = m.telephone
      where m.statut in ('nouvelle', 'acceptee', 'ramassee') or m.cree > now() - interval '30 days' order by m.id desc limit 200) x), '[]'),
    'comptes', coalesce((select jsonb_agg(jsonb_build_object('telephone', telephone, 'nom', nom, 'prenom', prenom, 'sexe', sexe, 'adresse', adresse,
      'quartier', quartier, 'cree', cree) order by cree) from mp_comptes where not verifie), '[]'),
    'nbComptes', (select count(*) from mp_comptes));
end $$;

create or replace function public.mp_admin_statut(s text, p_id bigint, p_statut text, p_message text default '', p_facture int default null) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  perform mp_admin_ok(s);
  if p_statut not in ('nouvelle', 'acceptee', 'ramassee', 'facturee', 'refusee') then raise exception 'Statut inconnu'; end if;
  update mp_commandes set statut = p_statut, message = left(coalesce(p_message, ''), 500), facture = coalesce(p_facture, facture), maj = now() where id = p_id;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.mp_admin_suivi(s text, lignes jsonb) returns jsonb language plpgsql security definer set search_path = public as $$
begin
  perform mp_admin_ok(s);
  delete from mp_suivi where true;
  insert into mp_suivi (numero, telephone, donnees)
    select (x->>'numero')::int, mp_tel(x->>'telephone'), x->'donnees' from jsonb_array_elements(lignes) x
    on conflict (numero) do update set telephone = excluded.telephone, donnees = excluded.donnees, maj = now();
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.mp_admin_compte(s text, p_tel text, p_action text, p_code text default '') returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare t text := mp_tel(p_tel);
begin
  perform mp_admin_ok(s);
  if p_action = 'confirmer' then update mp_comptes set verifie = true where telephone = t;
  elsif p_action = 'supprimer' then delete from mp_comptes where telephone = t;
  elsif p_action = 'code' then
    if coalesce(p_code, '') !~ '^[0-9]{4}$' then raise exception 'Le code doit avoir 4 chiffres.'; end if;
    update mp_comptes set code_hash = crypt(p_code, gen_salt('bf')), jeton = null, essais = 0, bloque_jusqu = null where telephone = t;
  else raise exception 'Action inconnue'; end if;
  if not found then return jsonb_build_object('erreur', 'Aucun compte avec ce numéro.'); end if;
  return jsonb_build_object('ok', true);
end $$;

revoke execute on function public.mp_admin_ok(text), public.mp_compte_de(text) from public, anon, authenticated;
grant execute on function public.mp_boutique(), public.mp_inscription(text, text, text, text, text, text, text, text), public.mp_connexion(text, text),
  public.mp_espace(text), public.mp_maj_compte(text, jsonb), public.mp_commander(text, jsonb), public.mp_annuler(text, bigint),
  public.mp_admin_publier(text, jsonb), public.mp_admin_lire(text), public.mp_admin_statut(text, bigint, text, text, int),
  public.mp_admin_suivi(text, jsonb), public.mp_admin_compte(text, text, text, text) to anon;
notify pgrst, 'reload schema';
`;
}

// Test d'installation : lit les commandes avec le secret puis publie la boutique et le suivi.
export async function installer(S) {
  await lire();
  await publierBoutique(S);
  await publierSuivi(true);
  const c = await getConf(); c.actif = true; await setConf(c);
}
