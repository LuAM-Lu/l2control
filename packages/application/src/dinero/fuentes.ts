/**
 * De dónde se trae la tasa del BCV — F3-04, §5.2, amenaza T6.
 *
 * El BCV no publica una API: publica el valor en su web. Aquí hay dos lectores:
 *  · la web del BCV (la fuente oficial), de la que se toma el valor del dólar y su fecha valor;
 *  · DolarApi (`ve.dolarapi.com`), un tercero que republica la oficial en JSON: sirve para
 *    comprobar la del BCV cuando las dos hablan del mismo día, y de respaldo si el BCV no responde.
 *
 * Todo lo que llega de fuera es una entrada NO confiable (§7.5): se valida con la misma forma que
 * una tasa tecleada y nunca se usa para cobrar sin que una persona la confirme. Un lector que
 * falla no lanza: devuelve por qué, y la sincronización sigue con lo demás (una comodidad, nunca
 * una dependencia).
 *
 * El análisis del texto está separado de la descarga para probarlo sin internet.
 */
import { X509Certificate } from "node:crypto";
import { get } from "node:https";
import { connect as tlsConnect, rootCertificates } from "node:tls";
import { RateValueSchema } from "@l2/contracts";
import { INTERMEDIOS_BCV } from "./certificado-bcv.ts";

export type NombreDeFuente = "BCV" | "DOLARAPI";

/** Lo que dice una fuente: el valor del dólar, el día para el que vale y lo que respondió. */
export interface LecturaDeTasa {
  readonly fuente: NombreDeFuente;
  readonly pair: "USD/VES";
  readonly value: string;
  readonly effectiveDate: string;
  /** Lo justo de la respuesta para auditarla (§5.2 `rawPayload`), no la página entera. */
  readonly crudo: Readonly<Record<string, string>>;
}

export type ResultadoDeLectura = { ok: true; lectura: LecturaDeTasa } | { ok: false; fuente: NombreDeFuente; error: string };

export type Lector = () => Promise<ResultadoDeLectura>;

export const URL_BCV = "https://www.bcv.org.ve/";
export const URL_DOLARAPI = "https://ve.dolarapi.com/v1/dolares/oficial";
const ESPERA_MS = 12_000;

/**
 * La web del BCV: el bloque `id="dolar"` trae el valor con coma decimal («857,00580000») y la
 * «Fecha Valor» trae el día en su atributo `content` («2026-09-28T00:00:00-04:00»).
 */
export function analizarBcv(html: string): ResultadoDeLectura {
  const fallo = (error: string): ResultadoDeLectura => ({ ok: false, fuente: "BCV", error });
  const bloque = html.match(/id="dolar"[\s\S]{0,1200}?<strong[^>]*>\s*([\d.,]+)\s*<\/strong>/);
  if (!bloque?.[1]) return fallo("La página del BCV no trae el valor del dólar donde se esperaba.");
  const fecha = html.match(/Fecha Valor:[\s\S]{0,300}?content="(\d{4}-\d{2}-\d{2})T/);
  if (!fecha?.[1]) return fallo("La página del BCV no trae la fecha valor donde se esperaba.");
  // Formato venezolano: puntos de miles (si los hubiera) y coma decimal.
  const value = bloque[1].replace(/\./g, "").replace(",", ".");
  const valido = RateValueSchema.safeParse(value);
  if (!valido.success) return fallo(`El BCV publicó un valor que no es una tasa: «${bloque[1]}».`);
  return {
    ok: true,
    lectura: {
      fuente: "BCV",
      pair: "USD/VES",
      value: valido.data,
      effectiveDate: fecha[1],
      crudo: { url: URL_BCV, valor: bloque[1], fechaValor: fecha[1] },
    },
  };
}

/**
 * DolarApi: `{"promedio": 855.6625, "fechaActualizacion": "2026-09-25T00:00:00-04:00", …}`. El
 * número se toma del TEXTO de la respuesta, no del JSON ya leído: `JSON.parse` lo convertiría en
 * un flotante, que es justo lo que una tasa no puede ser.
 */
export function analizarDolarApi(texto: string): ResultadoDeLectura {
  const fallo = (error: string): ResultadoDeLectura => ({ ok: false, fuente: "DOLARAPI", error });
  const valor = texto.match(/"promedio"\s*:\s*(\d+(?:\.\d+)?)/);
  const fecha = texto.match(/"fechaActualizacion"\s*:\s*"(\d{4}-\d{2}-\d{2})T/);
  if (!valor?.[1] || !fecha?.[1]) return fallo("DolarApi no trae el promedio o la fecha donde se esperaba.");
  const valido = RateValueSchema.safeParse(valor[1]);
  if (!valido.success) return fallo(`DolarApi publicó un valor que no es una tasa: «${valor[1]}».`);
  return {
    ok: true,
    lectura: {
      fuente: "DOLARAPI",
      pair: "USD/VES",
      value: valido.data,
      effectiveDate: fecha[1],
      crudo: { url: URL_DOLARAPI, valor: valor[1], fecha: fecha[1] },
    },
  };
}

/** Descarga con un plazo: una fuente colgada no puede dejar colgada la pantalla. */
async function descargar(url: string, fuente: NombreDeFuente): Promise<{ ok: true; texto: string } | { ok: false; error: string }> {
  try {
    const r = await fetch(url, {
      signal: AbortSignal.timeout(ESPERA_MS),
      headers: { "user-agent": "L2Control/1.0 (sincronizacion de tasa)" },
      redirect: "follow",
    });
    if (!r.ok) return { ok: false, error: `${fuente} respondió ${r.status}.` };
    return { ok: true, texto: await r.text() };
  } catch (e) {
    const causa = e instanceof Error && e.name === "TimeoutError" ? "no respondió a tiempo" : "no se pudo consultar";
    return { ok: false, error: `${fuente} ${causa}.` };
  }
}

/** Códigos TLS que indican cadena incompleta del servidor (falta un intermedio, no falsificación). */
const ERRORES_CADENA_INCOMPLETA = new Set(["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_GET_ISSUER_CERT"]);
/** Intermedios AIA ya verificados contra las raíces de Node durante la vida del proceso. */
const intermediosAia: string[] = [];
const MAX_CERT_BYTES = 16_384;
const ESPERA_AIA_MS = 6_000;

/** Raíces de Node analizadas una sola vez para verificar intermedios AIA (amenaza T6). */
let raicesNode: readonly X509Certificate[] | null = null;
function raicesConfiables(): readonly X509Certificate[] {
  if (!raicesNode) {
    raicesNode = rootCertificates.flatMap((pem) => {
      try {
        return [new X509Certificate(pem)];
      } catch {
        return [];
      }
    });
  }
  return raicesNode;
}

/**
 * Extrae las URLs `CA Issuers - URI:...` del campo `Authority Information Access` de un certificado.
 * Solo acepta URLs `http:` o `https:` hacia dominios públicos (nunca localhost ni IPs privadas).
 */
export function extraerUrlsAia(infoAccess: string | undefined): string[] {
  if (!infoAccess) return [];
  const urls: string[] = [];
  for (const m of infoAccess.matchAll(/CA Issuers\s*-\s*URI:(https?:\/\/[^\s\r\n]+)/gi)) {
    const raw = m[1]?.trim();
    if (!raw) continue;
    try {
      const u = new URL(raw);
      const h = u.hostname.toLowerCase();
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      if (h === "localhost" || h.endsWith(".local") || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(":")) continue;
      urls.push(u.href);
    } catch {
      // URL mal formada: ignorar.
    }
  }
  return urls;
}

/**
 * Verifica que un certificado intermedio descargado por AIA (DER o PEM) sea realmente una CA vigente
 * y esté **firmado criptográficamente por una raíz de confianza de Node** (amenaza T6: fail-closed).
 * Devuelve el PEM verificado o `null` si no cumple todas las condiciones.
 */
export function verificarIntermedioContraRaices(
  datos: Buffer | string,
  raices: readonly X509Certificate[] = raicesConfiables(),
  ahora: number = Date.now(),
): string | null {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(datos);
  } catch {
    return null;
  }
  if (!cert.ca) return null;
  const desde = Date.parse(cert.validFrom);
  const hasta = Date.parse(cert.validTo);
  if (!Number.isFinite(desde) || !Number.isFinite(hasta) || ahora < desde || ahora > hasta) return null;
  const firmadoPorRaiz = raices.some((raiz) => {
    try {
      return cert.checkIssued(raiz) && cert.verify(raiz.publicKey);
    } catch {
      return false;
    }
  });
  return firmadoPorRaiz ? cert.toString() : null;
}

/** Lee SOLO el certificado hoja del servidor para extraer sus URLs AIA (sin enviar HTTP ni confiar en él). */
function leerAiaDelServidor(url: string): Promise<string[]> {
  return new Promise((resolver) => {
    const { hostname, port } = new URL(url);
    const socket = tlsConnect(
      { host: hostname, port: Number(port) || 443, servername: hostname, rejectUnauthorized: false, timeout: ESPERA_AIA_MS },
      () => {
        const hoja = socket.getPeerCertificate(false);
        const info = typeof hoja?.infoAccess === "object" && hoja.infoAccess ? Object.entries(hoja.infoAccess).map(([k, v]) => `${k}:${(v ?? []).join(",")}`).join("\n") : undefined;
        let urls = extraerUrlsAia(info);
        if (urls.length === 0 && hoja?.raw) {
          try {
            urls = extraerUrlsAia(new X509Certificate(hoja.raw).infoAccess);
          } catch {
            // ignorar
          }
        }
        socket.destroy();
        resolver(urls);
      },
    );
    socket.on("timeout", () => {
      socket.destroy();
      resolver([]);
    });
    socket.on("error", () => resolver([]));
  });
}

/**
 * Si el BCV renueva su certificado con otro intermedio y no lo envía en su cadena, descarga el intermedio
 * desde su AIA y lo acepta SOLO si está firmado por una raíz de confianza de Node (amenaza T6).
 */
async function resolverIntermedioAia(url: string): Promise<string | null> {
  const urls = await leerAiaDelServidor(url);
  for (const aiaUrl of urls) {
    try {
      const r = await fetch(aiaUrl, { signal: AbortSignal.timeout(ESPERA_AIA_MS), redirect: "follow" });
      if (!r.ok) continue;
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length === 0 || buf.length > MAX_CERT_BYTES) continue;
      const pem = verificarIntermedioContraRaices(buf);
      if (pem) return pem;
    } catch {
      // probar siguiente URI si existe
    }
  }
  return null;
}

type RespuestaBcv = { ok: true; texto: string } | { ok: false; error: string; codigo?: string };

function peticionBcv(ca: readonly string[]): Promise<RespuestaBcv> {
  return new Promise((resolver) => {
    const peticion = get(
      URL_BCV,
      {
        ca: [...ca],
        headers: { "user-agent": "L2Control/1.0 (sincronizacion de tasa)" },
        timeout: ESPERA_MS,
      },
      (r) => {
        if (r.statusCode !== 200) {
          r.resume();
          return resolver({ ok: false, error: `BCV respondió ${r.statusCode ?? "sin código"}.` });
        }
        r.setEncoding("utf8");
        let texto = "";
        r.on("data", (trozo: string) => {
          texto += trozo;
        });
        r.on("end", () => resolver({ ok: true, texto }));
        r.on("error", () => resolver({ ok: false, error: "BCV cortó la respuesta." }));
      },
    );
    peticion.on("timeout", () => {
      peticion.destroy();
      resolver({ ok: false, error: "BCV no respondió a tiempo.", codigo: "ETIMEDOUT" });
    });
    peticion.on("error", (err: NodeJS.ErrnoException) => {
      const codigo = err.code ?? err.name;
      resolver({ ok: false, error: codigo ? `BCV no se pudo consultar (${codigo}).` : "BCV no se pudo consultar.", ...(codigo ? { codigo } : {}) });
    });
  });
}

/**
 * Descarga de la web del BCV con sus intermedios conocidos añadidos a las raíces (ver `certificado-bcv.ts`).
 * La verificación TLS sigue entera: si el BCV renueva con un intermedio nuevo y vuelve a omitirlo,
 * intenta resolverlo por AIA verificándolo criptográficamente contra las raíces de Node.
 */
async function descargarBcv(): Promise<{ ok: true; texto: string } | { ok: false; error: string }> {
  const primero = await peticionBcv([...rootCertificates, ...INTERMEDIOS_BCV, ...intermediosAia]);
  if (primero.ok || !primero.codigo || !ERRORES_CADENA_INCOMPLETA.has(primero.codigo)) return primero;
  const pem = await resolverIntermedioAia(URL_BCV);
  if (!pem) return primero;
  if (!intermediosAia.includes(pem)) intermediosAia.push(pem);
  return peticionBcv([...rootCertificates, ...INTERMEDIOS_BCV, ...intermediosAia]);
}

export const leerBcv: Lector = async () => {
  const r = await descargarBcv();
  return r.ok ? analizarBcv(r.texto) : { ok: false, fuente: "BCV", error: r.error };
};

export const leerDolarApi: Lector = async () => {
  const r = await descargar(URL_DOLARAPI, "DOLARAPI");
  return r.ok ? analizarDolarApi(r.texto) : { ok: false, fuente: "DOLARAPI", error: r.error };
};

/** Las fuentes reales, en orden de autoridad: la oficial primero. */
export const FUENTES_REALES: readonly Lector[] = [leerBcv, leerDolarApi];
