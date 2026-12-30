# Forge Glass

Forge Glass is the official visual system for Universal Data Forge. The approved reference below defines the desktop composition and visual hierarchy. Implementations should preserve its layout while marking every unavailable capability clearly.

![Owner-approved Forge Glass interface reference](forge-glass-reference.png)

## Composition

- A floating, retractable left rail contains the UFD identity, navigation, and concise local status.
- The center column leads with a large search command, data-type choices, available connectors, and a real results gallery.
- A right utility column holds supported collection settings and live download progress. On narrow screens it moves below the primary search and results flow.
- The top brand area and the content remain readable when the utility rail is collapsed or the browser is narrow.

## Materials, color, and type

- Use a graphite ground with controlled electric-blue and violet accents. Violet is reserved for primary actions and selected navigation; blue marks focused or active tooling. Green indicates verified success states.
- Apply Liquid Glass to functional chrome: the sidebar, floating command surfaces, and compact utility controls. Keep result cards, explanatory text, and settings rows on opaque or strongly tinted surfaces.
- Give glass surfaces a visible, restrained edge highlight and depth. Keep blur local to floating chrome and provide opaque fallbacks for unsupported or reduced-transparency environments.
- Use the platform system font stack. Do not bundle Apple system fonts. Keep headings bold and clear, labels compact, and body text comfortably readable.
- Use one coherent family of inline SVG line icons with shared dimensions, stroke, and rounded caps. Icons supplement labels and never replace them on important controls.

## Motion and performance

- Keep transitions short and tied to user actions. Honor `prefers-reduced-motion` and avoid continuous background motion.
- Avoid blur over large scrolling content. Opaque result surfaces preserve contrast and reduce compositing work on modest hardware.
- Collapse the side rails into clearly labelled controls on phones. Preserve practical touch targets and avoid horizontal page scrolling.

## Subject imagery

The ambient background may follow the current search subject. Use only a result that has passed the existing individual-rights eligibility check, through the local preview route. Keep it decorative, low contrast, and easy to disable. When no eligible image exists, use a quiet graphite gradient. Never use an image with pending or unknown rights as decoration.

## Capability truth

The visual reference contains future product areas. The interface must distinguish them from working features:

| Area | Current status |
| --- | --- |
| GBIF image search for the six configured fungi, capped at 50 | Available |
| Individual license checks, eligible previews, selection, and local downloads | Available |
| Per-image download progress and result details | Available |
| Free-form multilingual search and user-configurable filters | Coming later |
| Text, audio, video, and document collection | Coming later |
| iNaturalist, Wikimedia, Flickr, INPN, and other connectors | Not connected |
| Persistent history, project and dataset management, community features | Coming later |
| Advanced settings not currently backed by the collector | Coming later |

Do not show invented member counts, dataset counts, storage usage, search totals, active jobs, connector health, or download progress. A future control may be shown disabled with a clear “Coming later” label.

## Design skills

The Codex-compatible skills and their verified source revisions are recorded in [design-skills.md](design-skills.md). Universal Harness missions should invoke them by their installed names when a mission includes visual design or UX work. They are optional local guidance, not runtime dependencies of UFD.

## Future work

Create a separate `Universal Glass Design` skill after Forge Glass and MycoMap Forest Glass have enough validated components and accessibility/performance examples. That future skill should consolidate project-owned rules, avoid platform-specific asset copying, and remain independent of paid APIs or design dependencies.
