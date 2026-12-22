# Blog Instructions

These instructions apply to blog posts under `_posts/` and blog-related styles in `assets/css/main.scss`.

## Content Boundaries

- `_posts/` and `/blog/` are for work-related technical notes, engineering deep dives, and paper reviews.
- `_portfolio/` is exposed publicly as `/life/` and is for everyday life updates, photos, trips, and personal milestones.
- Keep work/technical long-form content in Blog and personal daily-life content in Life.

## Post Structure

- Use `_posts/YYYY-MM-DD-slug.md`.
- Include Jekyll front matter with `title`, `date`, `categories`, `tags`, and `excerpt`.
- Write technical posts primarily in Chinese, keeping established English technical terms where appropriate.
- Keep conclusions proportional to evidence. Clearly separate what was verified from limitations and unverified claims.
- Link cited papers, and link relevant open-source projects at first mention. In the related-projects section, show the full GitHub URL as visible link text rather than only the project name.

## Formulas

- Do not leave important display formulas in ordinary fenced code blocks.
- Wrap display formulas in:

  ```html
  <div class="formula-block" role="math">...</div>
  ```

- Keep formulas only slightly larger than body text. The intended style is `1.05rem`, weight `600`, subtle background, and a light left rule. Do not make them visually dominant.
- Use inline code for short inline expressions such as `X = L - 2` and `C_X = N_L / T^(L-X)`.

## Tables

- Wrap wide tables in `<div class="table-scroll" markdown="1">...</div>` so mobile layouts scroll inside the table instead of widening the page.
- Use `<div class="table-scroll config-table" markdown="1">` for experiment-configuration tables.
- Table headers must use bold sans-serif/黑体 text with dark ink. Configuration labels in the first column of `config-table` must also be bold sans-serif/黑体.
- Keep table borders and row separators clear enough to scan, while matching the site's light neutral palette.

## Figures

- Prefer original SVG diagrams under `images/` that explain the paper's concepts directly. Avoid copying paper figures unless necessary and compatible with the paper's license.
- Wrap figures consistently:

  ```html
  <figure class="diagram-figure">
    <div class="diagram-figure__viewport">
      <img src="{{ '/images/example.svg' | relative_url }}" alt="...">
    </div>
    <figcaption>...</figcaption>
  </figure>
  ```

- Include a descriptive `alt` and a self-contained caption.
- Diagrams must remain readable on mobile through `.diagram-figure__viewport` horizontal scrolling and must not widen the page.

## Technical and Experiment Reporting

- Explain relevant hardware behavior before using it to interpret results. For SSD-backed LSM experiments, explain NAND write/erase behavior, GC write amplification, cold/hot data mixing, TRIM, and storage utilization before the experiment section.
- Document test hardware, connection interfaces, and measurement limitations. For example, a USB-SATA bridge may hide TRIM, alter latency and queueing behavior, and prevent resetting the SSD between runs.
- Prefer same-engine strategy comparisons. Do not present cross-engine differences as proof of a policy difference when engine implementation details can dominate.
- State scale limitations and distinguish directional validation from a strict reproduction of the paper.

## Preview and Verification

- Build and preview with `./bin/serve --port 4001` when port `4000` is occupied.
- Check both desktop (about `1440px`) and mobile (about `390px`) viewports.
- Confirm that the article, figures, and tables do not create page-level horizontal overflow, and run `git diff --check`.
