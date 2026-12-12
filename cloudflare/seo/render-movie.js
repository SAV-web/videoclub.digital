/**
 * =================================================================
 *   EDGE SEO RENDERER (cloudflare/seo/render-movie.js)
 * =================================================================
 * Módulo modular independiente que renderiza la ficha HTML completa,
 * semántica, segura (con escapado) y con paridad contractual respecto
 * al antiguo template Astro.
 */

import {
  escapeHtml,
  parseList,
  isSeriesType,
  formatModalDuration,
  formatMetaUnitsHtml,
  formatYear,
  getTitleLengthClass,
  computeRatingPresentation,
  preserveHyphenatedWords,
  getPosterUrl,
  toSlug,
  genreToSlug,
  STUDIO_DATA,
  IGNORED_ACTORS_SET,
  SPECULATION_RULES,
  sanitizeExternalUrl
} from './seo-types.js';
import { renderSeoHead, renderStarsHtml } from './html-fragments.js';

export function renderMovieHtml(movie, options = {}) {
  const siteOrigin = options.siteOrigin || 'https://videoclub.digital';
  const baseUrl = options.baseUrl || '/';

  const isSeries = isSeriesType(movie.type);

  const posterPath = getPosterUrl(movie);
  const absolutePosterUrl = posterPath ? `${siteOrigin}${posterPath}` : '';

  const rawGenres = parseList(movie.genres_list);
  const directors = parseList(movie.directors_list);
  const rawActors = parseList(movie.actors_list).map((a) =>
    a === '(A)' || a === '(a)' ? 'Animación' : a
  );
  const schemaActors = rawActors.filter((a) => !IGNORED_ACTORS_SET.has(a.toLowerCase()));
  const studios = parseList(movie.studios_list);

  const canonicalUrl = `${siteOrigin}/titulo/${movie.slug}/`;

  const pageTitle = `${movie.title}${movie.year ? ` (${movie.year})` : ''} — Videoclub Digital`;
  const description = movie.synopsis
    ? movie.synopsis.slice(0, 155) + (movie.synopsis.length > 155 ? '…' : '')
    : `Ficha de ${movie.title} en Videoclub Digital.`;

  const countryCode = movie.countries?.code || null;
  const countryName = movie.countries?.name || '';
  const countrySlug = countryName ? toSlug(countryName) : null;

  const firstDirector = directors.length > 0 ? directors[0] : null;
  const firstDirectorSlug = firstDirector ? toSlug(firstDirector) : null;
  const spaTargetUrl = firstDirectorSlug
    ? `${baseUrl}director/${firstDirectorSlug}/?movie=${movie.id}`
    : `${baseUrl}?movie=${movie.id}`;

  const { episodesText, durationText } = formatModalDuration(movie.minutes, movie.episodes, isSeries);
  const episodesHtml = formatMetaUnitsHtml(episodesText);
  const durationHtml = formatMetaUnitsHtml(durationText);

  const titleLengthClass = getTitleLengthClass(movie.title);
  const displayOriginalTitle = movie.original_title?.trim() || movie.title;
  const origTitleLengthClass = getTitleLengthClass(displayOriginalTitle);
  const safeJw = sanitizeExternalUrl(movie.justwatch);
  const safeWiki = sanitizeExternalUrl(movie.wikipedia);
  const safeFa = sanitizeExternalUrl(movie.fa_id);
  const safeImdb = sanitizeExternalUrl(movie.imdb_id);

  // Estrellas continuas (0-3), clip-path y barras de votos FilmAffinity / IMDb
  const ratingPresentation = computeRatingPresentation(movie);
  const {
    faBarWidth,
    imdbBarWidth,
    formattedFaVotes,
    formattedImdbVotes
  } = ratingPresentation;

  const primaryGenre = rawGenres.length > 0 ? rawGenres[0] : null;
  const primaryGenreSlug = primaryGenre ? genreToSlug(primaryGenre) : null;

  // 1. JSON-LD Schema.org Movie / TVSeries
  const sameAs = [safeImdb, safeFa, safeWiki, safeJw].filter(Boolean);
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': isSeries ? 'TVSeries' : 'Movie',
    name: movie.title,
    ...(sameAs.length ? { sameAs } : {}),
    ...(movie.original_title ? { alternateName: movie.original_title } : {}),
    ...(movie.year ? { datePublished: String(movie.year) } : {}),
    ...(movie.synopsis ? { description: movie.synopsis } : {}),
    ...(absolutePosterUrl ? { image: absolutePosterUrl } : {}),
    ...(directors.length ? { director: directors.map(name => ({ '@type': 'Person', name })) } : {}),
    ...(schemaActors.length ? { actor: schemaActors.map(name => ({ '@type': 'Person', name })) } : {}),
    ...(movie.avg_rating
      ? {
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue: movie.avg_rating.toFixed(1),
            bestRating: '10',
            ratingCount: (movie.fa_votes || 0) + (movie.imdb_votes || 0),
          },
        }
      : {}),
  };

  // 2. BreadcrumbList Schema.org (URLs canónicas reales 200 OK)
  const breadcrumbElements = [
    {
      '@type': 'ListItem',
      position: 1,
      name: 'Inicio',
      item: `${siteOrigin}/`,
    },
  ];

  if (primaryGenre && primaryGenreSlug) {
    breadcrumbElements.push({
      '@type': 'ListItem',
      position: 2,
      name: primaryGenre,
      item: `${siteOrigin}/genero/${primaryGenreSlug}/`,
    });
  }

  breadcrumbElements.push({
    '@type': 'ListItem',
    position: breadcrumbElements.length + 1,
    name: movie.title,
    item: canonicalUrl,
  });

  const breadcrumbLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: breadcrumbElements,
  };

  // 3. Speculation Rules API (Prerender SPA y rutas de navegación frecuente)
  const speculationRules = SPECULATION_RULES;

  const headHtml = renderSeoHead({
    title: pageTitle,
    description,
    canonicalUrl,
    ogType: 'video.movie',
    ogImageUrl: absolutePosterUrl,
    includeModalCss: true,
    baseUrl,
    schemas: [jsonLd, breadcrumbLd],
    speculationRules,
  });

  // 4. Render HTML Markup
  return `<!DOCTYPE html>
<html lang="es" class="movie-seo-page">
${headHtml}
<body class="movie-seo-body">
  <!-- Fondo Decorativo Estático del Videoclub (Dual Adaptativo: Light / Dark) -->
  <div class="seo-backdrop" aria-hidden="true" role="presentation"></div>

  <!-- Cortina Oscura (Overlay con clic para volver al catálogo del videoclub) -->
  <a href="${baseUrl}" class="quick-view-overlay is-visible movie-seo-overlay" style="backdrop-filter: none; -webkit-backdrop-filter: none; text-decoration: none;" aria-label="Volver al videoclub"></a>

  <!-- Contenedor Ventana Modal (Quick View con z-index superior al header para evitar solapamientos con zoom) -->
  <div id="quick-view-modal" class="quick-view-modal is-visible" role="dialog" aria-modal="true" aria-labelledby="quick-view-title" style="z-index: calc(var(--z-index-overlay, 1999) + 10);">
    <div id="quick-view-content" class="quick-view-content">
      
      <!-- Ficha de Película con contrato de clases de la SPA -->
      <article class="movie-card is-quick-view" data-movie-id="${movie.id}">
        <div class="quick-view-inner">

          <!-- COLUMNA IZQUIERDA EN DESKTOP / ARRIBA EN MÓVIL (MEDIA) -->
          <div class="quick-view-media">
            
            <!-- Contenedor del Póster -->
            <div class="poster-container">
              <a href="${escapeHtml(spaTargetUrl)}" class="poster-media-link" aria-label="Abrir ${escapeHtml(movie.title)} en el videoclub" style="display:block; width:100%; position:relative; text-decoration:none; color:inherit;">
                ${posterPath ? `
                  <img 
                    src="${escapeHtml(posterPath)}" 
                    alt="Póster de ${escapeHtml(movie.title)}" 
                    width="428" 
                    height="535" 
                    loading="eager" 
                    fetchpriority="high"
                    class="${movie.thumbhash_st ? 'lazy-lqip' : 'loaded'}"
                    ${movie.thumbhash_st ? `style="background-image: url('${escapeHtml(movie.thumbhash_st)}'); background-size: cover; background-position: center;" onload="this.classList.add('loaded')"` : ''}
                  />
                ` : `
                  <div class="poster-fallback" style="aspect-ratio:4/5; display:flex; align-items:center; justify-content:center; font-size:3rem; background:var(--color-surface);">🎬</div>
                `}
                <div class="poster-overlay-guard"></div>
              </a>

              <!-- Bloque de estrellas y valoración -->
              <div class="card-rating-block">
                <a href="${escapeHtml(spaTargetUrl)}" class="star-rating-container has-average-rating is-interactive" style="display:flex; text-decoration:none;" title="Valorar en Videoclub Digital" aria-label="Valorar en Videoclub Digital">
                  ${renderStarsHtml(ratingPresentation, baseUrl)}
                </a>

                <!-- Botón CTA para abrir modal interactivo en SPA -->
                <a href="${escapeHtml(spaTargetUrl)}" class="card-action-btn" title="Añadir a mi lista en el videoclub" aria-label="Añadir a mi lista en el videoclub">
                  <svg class="icon-watchlist"><use href="${baseUrl}sprite.svg#icon-bookmark-plus"></use></svg>
                </a>
              </div>
            </div>

            <!-- Resumen: Título, Estudios y Año -->
            <div class="movie-info movie-summary">
              <div class="title-director-block">
                <h1 id="quick-view-title" data-template="title" class="movie-main-title ${titleLengthClass}">
                  <a href="${escapeHtml(spaTargetUrl)}" class="movie-title-link" style="color:inherit; text-decoration:none;">${escapeHtml(movie.title)}</a>
                </h1>
              </div>

              <div class="movie-meta">
                ${studios.length > 0 ? `
                  <div class="card-icons-line">
                    ${studios.map(code => {
                      const conf = STUDIO_DATA[code];
                      if (!conf) return '';
                      return `
                        <span class="platform-icon ${conf.class}" title="${escapeHtml(conf.title)}">
                          <svg width="${conf.w || 24}" height="${conf.h || 24}" fill="currentColor" viewBox="0 0 24 24">
                            <use href="${baseUrl}sprite.svg#${conf.id}"></use>
                          </svg>
                        </span>
                      `;
                    }).join('')}
                  </div>
                ` : ''}
                <div class="modal-horizontal-divider"></div>
                <div class="year-country-line">
                  <div class="year-flag-group">
                    ${movie.year ? `<span data-template="year"><a href="${baseUrl}?year=${movie.year}" class="year-link">${movie.year}</a>${escapeHtml(formatYear(movie.year, movie.year_end, isSeries, '', movie.type).substring(String(movie.year).length))}</span>` : ''}
                    ${countryCode ? `
                      <a href="${countrySlug ? `${baseUrl}${countrySlug}/` : '#'}" class="country-info" data-template="country-container" style="display:flex; text-decoration:none;" title="${escapeHtml(countryName)}" aria-label="Ver títulos de ${escapeHtml(countryName)} en el videoclub">
                        <span class="country-flag-icon" title="${escapeHtml(countryName)}">
                          <svg width="28" height="28"><use href="${baseUrl}flags.svg#flag-${escapeHtml(countryCode.toLowerCase())}"></use></svg>
                        </span>
                      </a>
                    ` : ''}
                  </div>
                </div>
              </div>
            </div>

          </div>

          <!-- COLUMNA DERECHA EN DESKTOP / ABAJO EN MÓVIL (DETALLES) -->
          <div class="quick-view-details">
            
            <!-- Duración, Episodios y Links Externos -->
            <div class="back-meta-header">
              <div class="episode-duration-group">
                ${episodesText ? `<span data-template="episodes">${episodesHtml}</span>` : ''}
                ${durationText ? `<span data-template="duration">${durationHtml}</span>` : ''}
                ${safeJw ? `
                  <a target="_blank" rel="noopener noreferrer" class="rating-line" href="${escapeHtml(safeJw)}" title="Ver en JustWatch" data-template="justwatch-link">
                    <svg class="rating-icon" fill="#9A1485"><use href="${baseUrl}sprite.svg#icon-justwatch"></use></svg>
                  </a>
                ` : ''}
                ${safeWiki ? `
                  <a target="_blank" rel="noopener noreferrer" class="rating-line" href="${escapeHtml(safeWiki)}" title="Ver en Wikipedia" data-template="wikipedia-link">
                    <svg class="rating-icon" fill="#B3404A"><use href="${baseUrl}sprite.svg#icon-wikipedia"></use></svg>
                  </a>
                ` : ''}
              </div>
            </div>

            <!-- Sección Puntuaciones: FilmAffinity e IMDb con barras -->
            <div class="ratings-container">
              ${movie.fa_rating ? `
                <div class="rating-line">
                  <a target="_blank" rel="noopener noreferrer" class="rating-left ${safeFa ? '' : 'disabled'}" ${safeFa ? `href="${escapeHtml(safeFa)}"` : ''} data-template="fa-link">
                    <svg class="rating-icon"><use href="${baseUrl}sprite.svg#icon-filmaffinity"></use></svg>
                    <span data-template="fa-rating">${movie.fa_rating.toFixed(1)}</span>
                  </a>
                  <span class="rating-votes-count">${escapeHtml(formattedFaVotes)}</span>
                  <div class="rating-bar-container" style="display:block;" data-votes="${escapeHtml(formattedFaVotes)}">
                    <div class="rating-bar" data-template="fa-votes-bar" style="width: ${faBarWidth}%; background-color: #2570b8;"></div>
                  </div>
                </div>
              ` : ''}

              ${movie.imdb_rating ? `
                <div class="rating-line">
                  <a target="_blank" rel="noopener noreferrer" class="rating-left ${safeImdb ? '' : 'disabled'}" ${safeImdb ? `href="${escapeHtml(safeImdb)}"` : ''} data-template="imdb-link">
                    <svg class="rating-icon" fill="#F5C618"><use href="${baseUrl}sprite.svg#icon-imdb"></use></svg>
                    <span data-template="imdb-rating">${movie.imdb_rating.toFixed(1)}</span>
                  </a>
                  <span class="rating-votes-count">${escapeHtml(formattedImdbVotes)}</span>
                  <div class="rating-bar-container" style="display:block;" data-votes="${escapeHtml(formattedImdbVotes)}">
                    <div class="rating-bar" data-template="imdb-votes-bar" style="width: ${imdbBarWidth}%; background-color: #f5c518;"></div>
                  </div>
                </div>
              ` : ''}
            </div>

            <!-- Título Original tras las Puntuaciones -->
            <div class="back-original-title-wrapper">
              <a href="${escapeHtml(spaTargetUrl)}" class="back-original-title-link" aria-label="Abrir ${escapeHtml(movie.title)} en el videoclub" title="Abrir en el videoclub">
                <span data-template="original-title" class="${origTitleLengthClass}">${escapeHtml(displayOriginalTitle)}</span>
              </a>
            </div>

            <!-- Director tras el Título Original -->
            ${directors.length > 0 ? `
              <div class="front-director-info" data-template="director">
                ${directors.map((name, i) => `
                  <a href="${baseUrl}director/${toSlug(name)}/">${escapeHtml(preserveHyphenatedWords(name))}</a>${i < directors.length - 1 ? ', ' : ''}
                `).join('')}
              </div>
            ` : ''}

            <!-- Géneros y Reparto Principal -->
            <div class="details-list">
              ${rawGenres.length > 0 ? `
                <div class="detail-item" data-template="genre-container">
                  <span class="detail-label">
                    <svg class="detail-icon" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><use href="${baseUrl}sprite.svg#icon-clapperboard"></use></svg>
                  </span>
                  <strong class="detail-label-title">Género.</strong>
                  <span class="detail-data" data-template="genre">
                    ${rawGenres.map((name, i) => {
                      const slug = genreToSlug(name) || toSlug(name);
                      return `<a href="${baseUrl}genero/${slug}/">${escapeHtml(preserveHyphenatedWords(name))}</a>${i < rawGenres.length - 1 ? ', ' : ''}`;
                    }).join('')}
                  </span>
                </div>
              ` : ''}

              ${rawActors.length > 0 ? `
                <div class="detail-item" data-template="actors-container">
                  <span class="detail-label">
                    <svg class="detail-icon" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><use href="${baseUrl}sprite.svg#icon-cast"></use></svg>
                  </span>
                  <strong class="detail-label-title">Reparto.</strong>
                  <span class="detail-data" data-template="actors">${rawActors.map((name, i) => {
                    const sep = i < rawActors.length - 1 ? ', ' : '';
                    if (IGNORED_ACTORS_SET.has(name.toLowerCase())) {
                      return `${escapeHtml(preserveHyphenatedWords(name))}${sep}`;
                    }
                    return `<a href="${baseUrl}actor/${toSlug(name)}/">${escapeHtml(preserveHyphenatedWords(name))}</a>${sep}`;
                  }).join('')}</span>
                </div>
              ` : ''}
            </div>

            <!-- Sinopsis -->
            ${movie.synopsis ? `
              <div class="scrollable-content">
                <div class="plot-summary-final">
                  <span class="detail-label">
                    <svg class="detail-icon" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><use href="${baseUrl}sprite.svg#icon-synopsis"></use></svg>
                  </span>
                  <strong class="detail-label-title">Sinopsis.</strong>
                  <span data-template="synopsis">${escapeHtml(preserveHyphenatedWords(movie.synopsis))}</span>
                </div>
              </div>
            ` : ''}

          </div>

        </div>
      </article>

    </div>
  </div>


  <script>
    (function () {
      var img = document.querySelector('.poster-container img.lazy-lqip');
      if (img) {
        if (img.complete) {
          img.classList.add('loaded');
        } else {
          img.addEventListener('load', function () { img.classList.add('loaded'); });
        }
      }

      var modal = document.getElementById('quick-view-modal');
      var content = document.getElementById('quick-view-content');
      if (!modal || !content) return;

      var spaHomeUrl = ${JSON.stringify(baseUrl)};

      // 1. En móvil: pulsar el cartel amplía/restaura su tamaño (70% <-> 100%) igual que en la SPA
      var posterLink = content.querySelector('.poster-media-link');
      if (posterLink) {
        posterLink.addEventListener('click', function (e) {
          if (window.matchMedia('(max-width: 768px)').matches) {
            e.preventDefault();
            modal.classList.toggle('hide-arrows');
          }
        });
      }

      // 2. En móvil vertical: deslizar hacia abajo desde el tope cierra la ficha y conduce a la SPA
      var startY = 0;
      var startX = 0;
      var currentY = 0;
      var startTime = 0;
      var isDragging = false;

      modal.addEventListener('touchstart', function (e) {
        if (!e.touches || e.touches.length !== 1) return;
        startY = e.touches[0].clientY;
        startX = e.touches[0].clientX;
        currentY = 0;
        isDragging = false;
        startTime = Date.now();
        modal.classList.remove('is-dragging');
      }, { passive: true });

      modal.addEventListener('touchmove', function (e) {
        if (!e.touches || e.touches.length !== 1) return;
        var deltaY = e.touches[0].clientY - startY;
        var deltaX = e.touches[0].clientX - startX;

        if (!isDragging) {
          if (Math.abs(deltaX) < 5 && Math.abs(deltaY) < 5) return;
          var isMobilePortrait = window.innerWidth <= 768 && window.innerHeight > window.innerWidth;
          if (isMobilePortrait && Math.abs(deltaY) > Math.abs(deltaX) && deltaY > 0 && content.scrollTop <= 5) {
            isDragging = true;
            modal.classList.add('is-dragging');
          }
        }

        if (isDragging) {
          if (e.cancelable) e.preventDefault();
          var translateY = deltaY < 0 ? -Math.pow(Math.abs(deltaY), 0.75) : deltaY;
          modal.style.transform = 'translate(-50%, ' + translateY + 'px)';
          currentY = deltaY;
        }
      }, { passive: false });

      var finishDrag = function () {
        if (!isDragging) return;
        modal.classList.remove('is-dragging');
        var duration = Date.now() - startTime;
        var velocityY = currentY / (duration || 1);

        if (currentY > 90 || velocityY > 0.5) {
          modal.style.transform = 'translate(-50%, 100%)';
          window.location.href = spaHomeUrl;
        } else {
          modal.style.transform = '';
        }
        isDragging = false;
        currentY = 0;
      };

      modal.addEventListener('touchend', finishDrag, { passive: true });
      modal.addEventListener('touchcancel', finishDrag, { passive: true });
    })();
  </script>
</body>
</html>
`;
}
