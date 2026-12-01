import { useState, type FormEvent, type ReactNode } from 'react'
import { useParams, useSearchParams } from 'react-router'
import { BedDouble, Building2, CheckCircle2, ChevronLeft, ChevronRight, Info, MapPin, Ruler } from 'lucide-react'
import { Button, Card, ErrorText, Field, inputCls, Loading } from '../../components/ui'
import { Brand } from '../../components/Layout'
import { PROPERTY_STATUS_LABEL } from '../../lib/labels'
import { askingPrice } from '../../lib/format'
import type { Property } from '../../lib/types'
import { usePublicProperty, useSubmitEnquiry } from './api'
import { getAmenityIcon } from './amenities'
import { commercialTypeOf, LAND } from './commercial'

export function PublicPropertyPage() {
  const { slug = '' } = useParams()
  const { data, isPending, isError, isFetching, refetch } = usePublicProperty(slug)
  return (
    <div className="min-h-dvh bg-white">
      <header className="border-b border-slate-100">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-4 sm:px-6">
          <Brand />
          <a href="#enquire" className="rounded-full bg-ink px-4 py-2 text-sm font-semibold text-white hover:bg-slate-700">Enquire</a>
        </div>
      </header>
      {isPending ? <Loading /> : isError ? (
        <div className="mx-auto max-w-md px-6 py-32 text-center" role="alert">
          <h1 className="text-xl font-bold text-slate-900">Couldn't load this property</h1>
          <p className="mt-2 mb-5 text-slate-500">Check your connection and try again.</p>
          <Button loading={isFetching} onClick={() => void refetch()}>Try again</Button>
        </div>
      ) : data ? <Listing p={data} /> : (
        <div className="mx-auto max-w-md px-6 py-32 text-center">
          <h1 className="text-xl font-bold text-slate-900">This property isn't available</h1>
          <p className="mt-2 text-slate-500">The link may have expired or the listing was taken down. Contact your Vertex Reality advisor for current options.</p>
        </div>
      )}
      <footer className="mt-16 border-t border-slate-100 py-8 text-center text-xs text-slate-400">© Vertex Reality · Ahmedabad's Luxury Real Estate Advisory</footer>
    </div>
  )
}

/** Buyer-facing explanations for jargon, shown as an ⓘ tooltip. */
const SPEC_INFO: Record<string, string> = {
  'Carpet area': "Area you can actually cover with a carpet. Doesn't include common areas like lift, lobby, etc.",
  'Built-up area': 'Carpet area + wall area.',
  'Super built-up area': 'Built-up area + common areas (lift, lobby, stairs, shaft, elevator etc.)',
}

const youtubeId = (url: string) => url.match(/(?:youtu\.be\/|v=|\/embed\/|\/shorts\/|\/live\/)([\w-]{11})/)?.[1]

function VideoSection({ url }: { url: string }) {
  const id = youtubeId(url)
  return (
    <Section title="Video tour">
      {id ? (
        <div className="aspect-video overflow-hidden rounded-2xl bg-slate-100">
          <iframe src={`https://www.youtube-nocookie.com/embed/${id}`} title="Property video tour" className="size-full border-0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowFullScreen />
        </div>
      ) : (
        <a href={url} target="_blank" rel="noreferrer" className="break-all font-semibold text-blue-700 hover:underline">Watch the video tour →</a>
      )}
    </Section>
  )
}

function InfoTip({ text }: { text: string }) {
  return (
    <span className="group relative inline-flex align-middle">
      <button type="button" aria-label="What does this mean?" className="text-slate-400 hover:text-blue-600 focus:text-blue-600">
        <Info className="size-3.5" />
      </button>
      <span role="tooltip" className="pointer-events-none absolute bottom-full left-1/2 z-10 mb-1.5 w-52 -translate-x-1/2 rounded-lg bg-slate-900 px-3 py-2 text-left text-xs font-normal text-white opacity-0 shadow-lg transition group-focus-within:opacity-100 group-hover:opacity-100">
        {text}
      </span>
    </span>
  )
}

function Listing({ p }: { p: Property }) {
  const [i, setI] = useState(0)
  const n = p.images.length
  const go = (d: number) => setI(x => (x + d + n) % n)

  return (
    <main className="mx-auto max-w-6xl px-4 pt-6 sm:px-6">
      {n > 0 && (
        <section aria-label="Gallery">
          <div className="relative aspect-[4/3] overflow-hidden rounded-2xl bg-slate-100 sm:aspect-[16/8]">
            <img src={p.images[i]} alt={`${p.title} — photo ${i + 1} of ${n}`} className="size-full object-cover" />
            {n > 1 && <>
              <button type="button" onClick={() => go(-1)} aria-label="Previous photo" className="absolute top-1/2 left-3 -translate-y-1/2 rounded-full bg-white/90 p-2 shadow hover:bg-white"><ChevronLeft className="size-5" /></button>
              <button type="button" onClick={() => go(1)} aria-label="Next photo" className="absolute top-1/2 right-3 -translate-y-1/2 rounded-full bg-white/90 p-2 shadow hover:bg-white"><ChevronRight className="size-5" /></button>
            </>}
            <span className="absolute right-3 bottom-3 rounded-full bg-black/55 px-2.5 py-1 text-xs font-semibold text-white">{i + 1} / {n}</span>
          </div>
          {n > 1 && (
            <div className="mt-3 flex gap-2 overflow-x-auto pb-1">
              {p.images.map((src, k) => (
                <button key={src + k} type="button" onClick={() => setI(k)} aria-label={`Show photo ${k + 1}`} className={`shrink-0 overflow-hidden rounded-lg ring-2 transition ${k === i ? 'ring-blue-600' : 'ring-transparent opacity-70 hover:opacity-100'}`}>
                  <img src={src} alt="" className="h-16 w-24 object-cover sm:h-20 sm:w-32" />
                </button>
              ))}
            </div>
          )}
          {p.images.some(src => src.startsWith('/img/demo/')) && (
            <p className="mt-2 text-xs text-slate-500">Representative images. <a href="/img/demo/credits.txt" target="_blank" rel="noreferrer" className="underline">Photo credits</a></p>
          )}
        </section>
      )}

      <div className="mt-8 grid gap-10 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <p className="text-sm font-semibold tracking-wide text-blue-700 uppercase">{p.project}</p>
          <h1 className="mt-1 text-3xl font-extrabold tracking-tight text-slate-900">{p.title}</h1>
          <p className="mt-2 flex items-center gap-1.5 text-slate-500"><MapPin className="size-4" /> {p.locality}, {p.city}</p>
          <div className="mt-5 flex flex-wrap items-center gap-3">
            <span className="text-3xl font-extrabold text-ink">{askingPrice(p.price)}</span>
            <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-xs font-bold text-emerald-700">{PROPERTY_STATUS_LABEL[p.status]}</span>
          </div>
          <div className="mt-6 flex flex-wrap gap-3 text-sm font-semibold text-slate-700">
            <span className="inline-flex items-center gap-2 rounded-xl bg-slate-50 px-4 py-2.5 ring-1 ring-slate-200">{p.segment === 'commercial' ? <Building2 className="size-4 text-blue-700" /> : <BedDouble className="size-4 text-blue-700" />} {p.config || commercialTypeOf(p)}</span>
            <span className="inline-flex items-center gap-2 rounded-xl bg-slate-50 px-4 py-2.5 ring-1 ring-slate-200"><Ruler className="size-4 text-blue-700" /> {p.area_sqft.toLocaleString('en-IN')} {p.specs['Area unit'] ?? 'sq ft'} {commercialTypeOf(p) === LAND || p.category === 'plot' || p.category === 'weekend_plot' ? 'plot' : <>carpet <InfoTip text={SPEC_INFO['Carpet area']} /></>}</span>
          </div>

          {p.description && <Section title="Overview"><p className="leading-relaxed whitespace-pre-line text-slate-600">{p.description}</p></Section>}
          {Object.keys(p.specs).length > 0 && (
            <Section title="Specifications">
              <dl className="grid gap-px overflow-hidden rounded-xl bg-slate-200 ring-1 ring-slate-200 sm:grid-cols-2">
                {Object.entries(p.specs).filter(([k]) => !HIDDEN_SPECS.includes(k)).map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-4 bg-white px-4 py-3 text-sm"><dt className="flex items-center gap-1.5 text-slate-500">{k}{SPEC_INFO[k] && <InfoTip text={SPEC_INFO[k]} />}</dt><dd className="text-right font-semibold text-slate-800">{v}</dd></div>
                ))}
              </dl>
            </Section>
          )}
          {p.specs['Video'] && <VideoSection url={p.specs['Video']} />}
          {p.amenities.length > 0 && (
            <Section title="Amenities">
              <ul className="grid gap-3 sm:grid-cols-2">
                {p.amenities.map(a => {
                  const Icon = getAmenityIcon(a)
                  return (
                    <li key={a} className="flex items-center gap-3 rounded-xl border border-slate-100 bg-slate-50/50 p-2.5 text-slate-800 transition hover:bg-slate-50 hover:border-slate-200">
                      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-blue-700 ring-1 ring-blue-700/10">
                        <Icon className="size-4" />
                      </span>
                      <span className="text-sm font-medium">{a}</span>
                    </li>
                  )
                })}
              </ul>
            </Section>
          )}
        </div>

        <aside id="enquire" className="lg:sticky lg:top-6 lg:self-start">
          <Card className="p-6 shadow-xl shadow-slate-200/60">
            {p.status === 'sold' || p.status === 'off_market'
              ? <p className="text-sm text-slate-600">This property is no longer available. Contact us for similar listings.</p>
              : <EnquiryForm p={p} />}
          </Card>
        </aside>
      </div>
    </main>
  )
}

/** Internal terms (commission, negotiation room) never reach buyers. */
const HIDDEN_SPECS = ['Area unit', 'Video', 'Brokerage', 'Brokerage negotiable', 'Price negotiable']

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <section className="mt-10"><h2 className="mb-4 text-lg font-bold text-slate-900">{title}</h2>{children}</section>
}

function EnquiryForm({ p }: { p: Property }) {
  const [params] = useSearchParams()
  const cp = params.get('cp')?.trim() || ''
  const enquire = useSubmitEnquiry(p)
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    const s = (k: string) => String(f.get(k) ?? '').trim()
    enquire.mutate({ name: s('name'), phone: s('phone'), email: s('email'), message: s('message'), cp })
  }
  if (enquire.isSuccess) return (
    <div className="py-6 text-center">
      <CheckCircle2 className="mx-auto size-10 text-emerald-600" />
      <h2 className="mt-3 text-lg font-bold text-slate-900">Thank you</h2>
      <p className="mt-1 text-sm text-slate-500">A Vertex Reality advisor will call you shortly about {p.title}.</p>
    </div>
  )
  return (
    <form onSubmit={submit} className="space-y-4">
      <div>
        <h2 className="text-lg font-bold text-slate-900">Enquire now</h2>
        <p className="text-sm text-slate-500">Get pricing, floor plans or book a private visit.</p>
        {cp && <p className="mt-1 text-xs font-medium text-slate-400">Presented by {cp}</p>}
      </div>
      <Field label="Name"><input name="name" required autoComplete="name" className={inputCls} /></Field>
      <Field label="Mobile"><input name="phone" required inputMode="tel" autoComplete="tel" className={inputCls} placeholder="+91" /></Field>
      <Field label="Email (optional)"><input name="email" type="email" autoComplete="email" className={inputCls} /></Field>
      <Field label="Message"><textarea name="message" rows={3} className={inputCls} defaultValue={`I'm interested in ${p.title}. Please share more details.`} /></Field>
      <ErrorText error={enquire.error} />
      <Button type="submit" className="w-full" disabled={enquire.isPending}>Request a call back</Button>
    </form>
  )
}
