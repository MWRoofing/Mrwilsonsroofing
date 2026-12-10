// ============================================================
// JSON-LD builders (playbook §7). Every block is generated from
// src/data/client.json so the markup can never disagree with the footer,
// the contact page or the Google Business Profile. Never hand-type schema
// in a page: call a builder and pass the nodes to <Base schema={[...]}>.
//
// The graph is one entity, referenced everywhere: the RoofingContractor node
// carries a stable @id (https://mrwilsonsroofing.com/#business) and every
// Service, Person and WebPage points back at it.
// ============================================================
import client from '../data/client.json';

export const ORIGIN = client.url.replace(/\/$/, '');
export const BUSINESS_ID = `${ORIGIN}/#business`;
export const WEBSITE_ID = `${ORIGIN}/#website`;
export const LOGO_URL = `${ORIGIN}/images/logo-mr-wilsons-roofing-contracting-black.webp`;

const DAY = { Monday: 'Monday', Tuesday: 'Tuesday', Wednesday: 'Wednesday', Thursday: 'Thursday', Friday: 'Friday', Saturday: 'Saturday', Sunday: 'Sunday' } as const;

type Node = Record<string, unknown>;

/** Opening hours from client.json. "By appointment" days carry no hours block
 *  on purpose: schema has no honest way to say "call first". */
function openingHours(): Node[] {
  return client.hours
    .filter((h: any) => h.opens && h.closes)
    .map((h: any) => ({
      '@type': 'OpeningHoursSpecification',
      dayOfWeek: h.days.map((d: keyof typeof DAY) => DAY[d]),
      opens: h.opens,
      closes: h.closes,
    }));
}

function areaServed(): Node[] {
  return client.serviceAreas.map((a: any) => ({ '@type': a.type || 'Place', name: a.name }));
}

/** The business entity. Injected on every page by Base.astro. */
export function businessNode(): Node {
  const node: Node = {
    '@type': client.schemaType,
    '@id': BUSINESS_ID,
    name: client.displayName,
    legalName: client.legalName,
    description: client.tagline,
    url: `${ORIGIN}/`,
    telephone: client.phone.e164,
    email: client.email,
    address: {
      '@type': 'PostalAddress',
      streetAddress: client.address.street,
      addressLocality: client.address.city,
      addressRegion: client.address.region,
      postalCode: client.address.zip,
      addressCountry: client.address.country,
    },
    openingHoursSpecification: openingHours(),
    areaServed: areaServed(),
    logo: { '@type': 'ImageObject', url: LOGO_URL },
    image: `${ORIGIN}/images/og/home.jpg`,
    knowsAbout: client.services.map((s: any) => s.name),
  };
  if (client.geo && (client.geo as any).lat) {
    node.geo = { '@type': 'GeoCoordinates', latitude: (client.geo as any).lat, longitude: (client.geo as any).lng };
  }
  const sameAs = [...(client.sameAs || []), ...(client.gbpUrl ? [client.gbpUrl] : [])];
  if (sameAs.length) node.sameAs = sameAs;
  if (client.founded) node.foundingDate = String(client.founded);
  if (client.owners?.length) node.founder = client.team.filter((t: any) => client.owners.includes(t.name)).map((t: any) => ({ '@id': personId(t.slug) }));
  return node;
}

export function websiteNode(): Node {
  return {
    '@type': 'WebSite',
    '@id': WEBSITE_ID,
    url: `${ORIGIN}/`,
    name: client.displayName,
    publisher: { '@id': BUSINESS_ID },
  };
}

export function webPageNode(path: string, title: string, description: string, extra: Node = {}): Node {
  const url = `${ORIGIN}${path}`;
  return {
    '@type': 'WebPage',
    '@id': `${url}#webpage`,
    url,
    name: title,
    description,
    isPartOf: { '@id': WEBSITE_ID },
    about: { '@id': BUSINESS_ID },
    inLanguage: 'en-US',
    ...extra,
  };
}

/** A Service block: the service page (or a section of it) tied to the one business.
 *  A service-area page passes its own town as `area`; everything else serves
 *  the areas listed in client.json. */
export function serviceNode(name: string, description: string, path: string, area?: { name: string; type?: string }): Node {
  return {
    '@type': 'Service',
    '@id': `${ORIGIN}${path}`,
    name,
    serviceType: name,
    description,
    url: `${ORIGIN}${path}`,
    provider: { '@id': BUSINESS_ID },
    areaServed: area ? [{ '@type': area.type || 'Place', name: area.name }] : areaServed(),
  };
}

/** FAQPage from the visible <details> accordion. Every Q and A must be on the
 *  page verbatim: the builder takes the same array the markup renders. */
export function faqNode(items: { q: string; a: string }[]): Node {
  return {
    '@type': 'FAQPage',
    mainEntity: items.map((i) => ({
      '@type': 'Question',
      name: i.q,
      acceptedAnswer: { '@type': 'Answer', text: i.a },
    })),
  };
}

/** BreadcrumbList for every page below the top level, from the URL path. */
export function breadcrumbNode(path: string, labels: Record<string, string> = {}): Node | null {
  const parts = path.split('/').filter(Boolean);
  if (!parts.length) return null;
  const items = [{ name: 'Home', item: `${ORIGIN}/` }];
  let acc = '';
  for (const p of parts) {
    acc += `/${p}`;
    items.push({ name: labels[p] || p.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()), item: `${ORIGIN}${acc}/` });
  }
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((it, i) => ({ '@type': 'ListItem', position: i + 1, name: it.name, item: it.item })),
  };
}

export const personId = (slug: string) => `${ORIGIN}/about/#${slug}`;

/** One Person node per team member in client.json (§7). */
export function personNodes(): Node[] {
  return client.team.map((t: any) => {
    const node: Node = {
      '@type': 'Person',
      '@id': personId(t.slug),
      name: t.name,
      jobTitle: t.role,
      worksFor: { '@id': BUSINESS_ID },
      description: t.bio,
    };
    if (t.photo) node.image = `${ORIGIN}${t.photo}`;
    if (t.sameAs?.length) node.sameAs = t.sameAs;
    return node;
  });
}

/** Serialise a graph. Base.astro adds the business and website nodes itself. */
export function graph(nodes: (Node | null | undefined)[]): string {
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': nodes.filter(Boolean) });
}
