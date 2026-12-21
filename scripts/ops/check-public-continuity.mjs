import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";
import { connect } from "node:tls";

const resolverAddresses = ["1.1.1.1", "8.8.8.8"];
const timeoutMs = 8000;
const primaryOrigins = ["https://pedeaqui.pp.ua", "https://www.pedeaqui.pp.ua"];
const alternate = process.env.PEDEAQUI_ALTERNATE_ORIGIN?.trim();

function requireHttpsOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || value.replace(/\/$/, "") !== url.origin) {
    throw new Error("Informe apenas a origem HTTPS no formato https://dominio");
  }
  return url.origin;
}

async function checkDns(hostname, address) {
  const resolver = new Resolver({ timeout: 2500, tries: 1 });
  resolver.setServers([address]);
  const addresses = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
  if (!addresses.some(result => result.status === "fulfilled" && result.value.length > 0)) {
    throw new Error(addresses.map(result => result.reason?.code ?? "sem endereço").join(", "));
  }
}

function checkCertificate(url) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    const socket = connect({
      host,
      port: Number(url.port || 443),
      ...(isIP(host) ? {} : { servername: host }),
    }, () => {
      const expires = Date.parse(socket.getPeerCertificate().valid_to);
      socket.end();
      if (!Number.isFinite(expires)) return reject(new Error("Validade do certificado indisponível"));
      const daysRemaining = Math.floor((expires - Date.now()) / 86_400_000);
      const minimumDays = isIP(host) ? 1 : 14;
      if (daysRemaining < minimumDays) return reject(new Error(`Certificado vence em ${daysRemaining} dias`));
      resolve({ daysRemaining });
    });
    socket.once("error", reject);
    socket.setTimeout(timeoutMs, () => socket.destroy(new Error("Tempo limite de TLS")));
  });
}

async function checkRoute(origin, allowedOrigins, route) {
  let url = new URL(route, origin);
  let response;
  const signal = AbortSignal.timeout(timeoutMs);
  for (let redirects = 0; redirects <= 4; redirects++) {
    response = await fetch(url, { redirect: "manual", signal, cache: "no-store" });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw new Error("Redirecionamento sem destino");
    url = new URL(location, url);
    if (!allowedOrigins.includes(url.origin) || url.pathname !== route) {
      throw new Error("Redirecionamento para fora da rota ou dos domínios autorizados");
    }
  }
  if (response?.status !== 200) {
    await response?.body?.cancel();
    throw new Error(`HTTP ${response?.status ?? "sem resposta"}`);
  }
  if (route === "/api/health") {
    const body = await response.json();
    if (body.service !== "pedeaqui" || body.status !== "ok") {
      throw new Error("A resposta não confirma o runtime do PedeAqui");
    }
  } else {
    const check = route === "/planos" ? /Planos e preços/i : /Criar conta/i;
    if (!response.headers.get("content-type")?.includes("text/html") || !check.test(await response.text())) {
      throw new Error("A resposta não contém a página esperada");
    }
  }
  return { status: response.status, destination: url.origin };
}

async function report(origin, check, run) {
  try {
    const details = await run();
    return { origin, check, ok: true, ...details };
  } catch (error) {
    return { origin, check, ok: false, reason: error.cause?.code ?? error.message };
  }
}

async function checkOrigin(origin, allowedOrigins) {
  const url = new URL(origin);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const dnsChecks = isIP(host) ? [] : resolverAddresses.map(address =>
    report(origin, `DNS ${address}`, () => checkDns(host, address)));
  return Promise.all([
    ...dnsChecks,
    report(origin, "TLS", () => checkCertificate(url)),
    ...["/api/health", "/planos", "/cadastro"].map(route =>
      report(origin, route, () => checkRoute(origin, allowedOrigins, route))),
  ]);
}

const targets = primaryOrigins.map(origin => checkOrigin(origin, primaryOrigins));
if (alternate) {
  const origin = requireHttpsOrigin(alternate);
  if (primaryOrigins.includes(origin)) throw new Error("O endereço alternativo deve ser distinto do principal");
  targets.push(checkOrigin(origin, [origin]));
} else {
  console.log("Endereço alternativo não configurado nesta execução.");
}
const results = (await Promise.all(targets)).flat();
for (const result of results) console.log(JSON.stringify(result));
if (results.some(result => !result.ok)) process.exitCode = 1;
