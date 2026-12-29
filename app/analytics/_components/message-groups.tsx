"use client";

import { DEFAULT_TEMPLATES, TEMPLATE_META, WELCOME_ASK_ADDRESS_KEY, WELCOME_KEYS, WELCOME_NUDGE_KEY } from "@/lib/templates";
import type { TemplateKey } from "@/lib/types";
import { WELCOME_DAILY_CAP, WELCOME_HOURLY_CAP, hasLink, splitVariants } from "@/lib/welcome-policy";
import { WelcomePhotoPicker, type WelcomePhotosState } from "../../components/welcome-photos";
import type { DraftProps } from "./settings-groups";
import { MESSAGE_KEYS, customText } from "./settings-draft";
import { Chevron, ErrorNote, FOCUS_RING, HowItWorks, TEXTAREA, TEXT_BUTTON, plural } from "./shared";

export function WelcomeGroup({ draft, onChange, photos }: DraftProps & { photos: WelcomePhotosState }) {
  const askAddress = draft.templates?.askAddress?.trim() || DEFAULT_TEMPLATES.askAddress;
  const box = (key: TemplateKey, empty: Pick<WelcomeBoxProps, "emptyStatus" | "emptyNote">, slot?: number) => (
    <WelcomeBox
      key={key}
      templateKey={key}
      text={draft.templates?.[key] ?? ""}
      photoCount={photos.media.filter((m) => m.slot === slot).length}
      onText={(text) => onChange({ templates: { ...draft.templates, [key]: text } })}
      {...empty}
    >
      {slot !== undefined && photos.configured !== false && <WelcomePhotoPicker slot={slot} state={photos} />}
    </WelcomeBox>
  );
  return (
    <div>
      <p className="text-sm font-semibold text-ink-soft">
        Sent on its own, day or night, when someone messages you for the very first time. Empty messages are skipped. Empty them all to turn
        the welcome off.
      </p>
      <HowItWorks>
        <p>Their message is read, then each one goes out after a short “typing…” pause. Anyone who chatted or ordered before never gets it.</p>
        <p>
          <strong className="font-extrabold text-ink">Keeping your number safe:</strong>{" "}
          write a second version under a line with just{" "}
          <code className="rounded bg-surface-soft px-1.5 font-bold text-ink">---</code> so customers don&rsquo;t all get the same text. Text
          with a link is never sent on its own. At most {WELCOME_HOURLY_CAP} welcomes go out in an hour and {WELCOME_DAILY_CAP} in a day.
          After that, you reply by hand.
        </p>
        <p>
          <strong className="font-extrabold text-ink">When they say yes:</strong>{" "}
          if their first reply is a clear yes (ow, ok, mata ekak
          ewanna, ඔව්…), the “When they say yes” message goes out and the chat moves to Awaiting address. A question, a no, or anything
          unclear is left for you. Nothing is sent on its own once you have replied by hand.
        </p>
        <p>Photos save as soon as you pick them. The texts wait for Save.</p>
      </HowItWorks>
      {photos.configured === false && <p className="mb-2 text-sm font-semibold text-ink-soft">Photos aren&rsquo;t set up yet.</p>}
      {photos.error && <ErrorNote className="mb-2">{photos.error}</ErrorNote>}
      <div className="mt-1 divide-y-2 divide-cardline/50 overflow-hidden rounded-[1.4rem] border-2 border-cardline bg-surface">
        {WELCOME_KEYS.map((key, slot) => box(key, NOT_SENT, slot))}
        {box(WELCOME_NUDGE_KEY, NOT_SENT)}
        {box(WELCOME_ASK_ADDRESS_KEY, {
          emptyStatus: "Uses your “Ask for address” message",
          emptyNote: (
            <HowItWorks label="See your “Ask for address” message">
              <p className="whitespace-pre-wrap">{askAddress}</p>
            </HowItWorks>
          ),
        })}
      </div>
    </div>
  );
}

const NOT_SENT = { emptyStatus: "Not sent", emptyNote: null };

interface WelcomeBoxProps {
  templateKey: TemplateKey;
  text: string;
  photoCount: number;
  /** What the closed row says, and what sits under the box, while there is no text. */
  emptyStatus: string;
  emptyNote: React.ReactNode;
  onText: (text: string) => void;
  children?: React.ReactNode;
}

function WelcomeBox({ templateKey, text, photoCount, emptyStatus, emptyNote, onText, children }: WelcomeBoxProps) {
  const meta = TEMPLATE_META[templateKey];
  const versions = splitVariants(text);
  const linked = versions.filter(hasLink).length;
  const photos = photoCount > 0 ? plural(photoCount, "photo") : "";
  const warning =
    linked === 0
      ? null
      : linked < versions.length
        ? `${linked} of ${versions.length} versions won’t be sent, because of a link`
        : `Has a link, so ${photos ? "only the photos are" : "it won’t be"} sent`;
  const details = [photos, versions.length > 1 && plural(versions.length, "version")].filter(Boolean).join(", ");
  const status =
    warning ??
    (versions.length > 0
      ? `${details && `${details}: `}${versions[0].replace(/\s+/g, " ")}`
      : photos
        ? `${photos}, no text`
        : emptyStatus);
  return (
    // A named group, so the disclosure inside keeps its own arrow.
    <details className="group/box">
      <summary className={`${ROW} ${FOCUS_RING} focus-visible:ring-inset`}>
        <span className="min-w-0 flex-1">
          <span className="block font-display text-base font-extrabold leading-tight text-ink">{meta.label}</span>
          <span className={`block text-sm group-open/box:hidden ${warning ? "font-extrabold text-flame-dark" : "truncate font-semibold text-ink-soft"}`}>
            {status}
          </span>
        </span>
        <Chevron className="text-ink-soft transition-transform group-open/box:rotate-90" />
      </summary>
      <div className="px-4 pb-4">
        <p id={`${templateKey}-hint`} className="mb-2 text-sm font-semibold text-ink-soft">{meta.hint}</p>
        <textarea
          rows={3}
          aria-label={`${meta.label} text`}
          aria-describedby={`${templateKey}-hint`}
          placeholder="Type a message"
          className={TEXTAREA}
          value={text}
          onChange={(e) => onText(e.target.value)}
        />
        {warning && <p role="status" className="mt-1 text-sm font-extrabold text-flame-dark">{warning}.</p>}
        {versions.length > 1 && <p className="mt-1 text-sm font-semibold text-ink-soft">{plural(versions.length, "version")}, shared out between customers.</p>}
        {versions.length === 0 && emptyNote}
        {children}
      </div>
    </details>
  );
}

const ROW =
  "flex min-h-[4.25rem] cursor-pointer list-none items-center gap-3 px-4 py-2.5 hover:bg-surface-soft [&::-webkit-details-marker]:hidden";

/** The courier's updates send these; the rest wait for a tap. */
const SENT_BY_TRACKING: readonly TemplateKey[] = ["outForDelivery", "rescheduledDelivery", "deliveredThanks", "returnedApology"];

export function MessagesGroup({ draft, onChange }: DraftProps) {
  const lists = [
    { title: "You send these", keys: MESSAGE_KEYS.filter((key) => !SENT_BY_TRACKING.includes(key)) },
    { title: "Sent on their own as parcels move", keys: SENT_BY_TRACKING },
  ];
  const setText = (key: TemplateKey, text: string | undefined) => onChange({ templates: { ...draft.templates, [key]: text } });
  return (
    <div>
      <p className="text-sm font-semibold text-ink-soft">Tap a message to read or change it.</p>
      <HowItWorks label="How the fill-in words work">
        <p>
          Words like <code className="font-bold text-ink">{"{{total}}"}</code> and <code className="font-bold text-ink">{"{{tracking}}"}</code> are
          filled in for each order. If one has nothing to show yet, its whole line is left out.
        </p>
      </HowItWorks>
      {lists.map((list) => (
        <section key={list.title} aria-label={list.title} className="mt-3 first-of-type:mt-1">
          <h3 className="mb-1.5 px-1 font-display text-sm font-extrabold text-ink">{list.title}</h3>
          <div className="divide-y-2 divide-cardline/50 overflow-hidden rounded-[1.4rem] border-2 border-cardline bg-surface">
            {list.keys.map((key) => (
              <Message
                key={key}
                templateKey={key}
                text={draft.templates?.[key]}
                custom={Boolean(customText(draft.templates, key))}
                onText={(text) => setText(key, text)}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function Message({
  templateKey,
  text,
  custom,
  onText,
}: {
  templateKey: TemplateKey;
  /** Undefined until the owner changes it: the standard message shows. */
  text: string | undefined;
  custom: boolean;
  onText: (text: string | undefined) => void;
}) {
  const meta = TEMPLATE_META[templateKey];
  const shown = text ?? DEFAULT_TEMPLATES[templateKey];
  return (
    <details className="group">
      <summary
        className={`${ROW} ${FOCUS_RING} focus-visible:ring-inset`}
      >
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2">
            <span className="font-display text-base font-extrabold leading-tight text-ink">{meta.label}</span>
            {custom && <span className="rounded-full bg-grape-tint px-2 text-xs font-extrabold leading-5 text-grape-dark">customized</span>}
          </span>
          <span className="block truncate text-sm font-semibold text-ink-soft group-open:hidden">
            {(shown.trim() || DEFAULT_TEMPLATES[templateKey]).replace(/\s+/g, " ")}
          </span>
        </span>
        <Chevron className="text-ink-soft transition-transform group-open:rotate-90" />
      </summary>
      <div className="px-4 pb-4">
        <p id={`${templateKey}-hint`} className="mb-2 text-sm font-semibold text-ink-soft">{meta.hint}</p>
        <textarea
          rows={4}
          aria-label={`${meta.label} message`}
          aria-describedby={`${templateKey}-hint`}
          className={TEXTAREA}
          value={shown}
          onChange={(e) => onText(e.target.value)}
        />
        <div className="mt-1 flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 text-sm font-semibold text-ink-soft">
          {!shown.trim() && <span>Empty, so the standard message is used.</span>}
          {meta.placeholders.length > 0 && (
            <span>
              Fills in{" "}
              {meta.placeholders.map((word) => (
                <code key={word} className="mr-1.5 inline-block rounded-md bg-sky-tint px-1.5 font-mono text-xs font-bold leading-6 text-sky-dark">
                  {word}
                </code>
              ))}
            </span>
          )}
          {(custom || !shown.trim()) && (
            <button type="button" onClick={() => onText(undefined)} className={`ml-auto ${TEXT_BUTTON}`}>
              Back to standard
            </button>
          )}
        </div>
      </div>
    </details>
  );
}
