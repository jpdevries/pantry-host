import { ChatCircleText, Microphone, ShieldCheck } from '@phosphor-icons/react';

const points = [
  {
    icon: ChatCircleText,
    title: 'Text it',
    body: <>Ask &ldquo;What can I make for&nbsp;dinner?&rdquo; or add groceries from Telegram. Only the accounts you list get an&nbsp;answer.</>,
  },
  {
    icon: Microphone,
    title: 'Ask Siri',
    body: <>Say it out loud with an iOS&nbsp;Shortcut and hear the answer, at home or away over&nbsp;Tailscale.</>,
  },
  {
    icon: ShieldCheck,
    title: 'Keep your recipes safe',
    body: <>The bot can look things up, add and update. It can&rsquo;t delete your recipes, menus, cookware, or&nbsp;kitchens.</>,
  },
];

/** The Pi 5 setup with a bot on board. Sits inside the Raspberry Pi section. */
export default function PiFive() {
  return (
    <div id="raspberry-pi-5" className="mt-6 rounded-xl border border-[var(--color-border-card)] bg-[var(--color-bg-card)] p-6 sm:p-8 scroll-mt-20">
      <h3 className="text-2xl font-bold text-center mb-4">
        Level up to a Pi&nbsp;5
      </h3>
      <p className="text-center text-[var(--color-text-secondary)] text-sm sm:text-base max-w-2xl mx-auto mb-8 leading-relaxed">
        Run Pantry&nbsp;Host and its own <abbr title="Model Context Protocol">MCP</abbr> efficiently with plenty of room to&nbsp;spare.{' '}
        <a href="https://github.com/NousResearch/hermes-agent" className="underline hover:text-[var(--color-text-primary)]" target="_blank" rel="noopener noreferrer">Hermes&nbsp;Agent</a>{' '}
        answers from your own pantry and recipes over&nbsp;MCP.
      </p>
      <ul className="grid sm:grid-cols-3 gap-6 mb-8">
        {points.map((p) => (
          <li key={p.title}>
            <div className="mb-3 flex justify-center opacity-60">
              <p.icon size={24} weight="light" aria-hidden="true" />
            </div>
            <h4 className="text-lg font-bold font-serif text-center mb-2">{p.title}</h4>
            <p className="text-sm text-center text-[var(--color-text-secondary)] leading-relaxed">{p.body}</p>
          </li>
        ))}
      </ul>
      <p className="text-center">
        <a
          href="https://github.com/jpdevries/pantry-host/tree/main/packages/image#raspberry-pi-5"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-block px-5 py-2.5 text-sm font-semibold rounded-lg bg-[var(--color-accent)] text-[var(--color-bg-body)] hover:bg-[var(--color-accent-hover)] transition-colors"
        >
          Build a Pi&nbsp;5 card
        </a>
      </p>
      <p className="text-center text-xs text-[var(--color-text-secondary)] mt-4">
        Telegram comes pre&#8209;configured: just add your bot&nbsp;token and Anthropic API&nbsp;key.<br />
        Hermes also supports Discord, Slack, WhatsApp and Signal, but you&rsquo;d set those up&nbsp;yourself.
      </p>
    </div>
  );
}
