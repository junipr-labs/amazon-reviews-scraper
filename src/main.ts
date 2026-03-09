import { Actor, log } from 'apify';
import { PlaywrightCrawler, type PlaywrightCrawlingContext } from 'crawlee';

interface ActorInput {
    asins: string[];
    productUrls: string[];
    maxReviews: number;
    filterRating: string;
    filterVerified: boolean;
    sortBy: string;
    dateFrom: string;
    dateTo: string;
    searchKeyword: string;
    includeImages: boolean;
    includeProductInfo: boolean;
    marketplace: string;
    language: string;
    proxyConfiguration: {
        useApifyProxy?: boolean;
        apifyProxyGroups?: string[];
        proxyUrls?: string[];
    };
}

interface ReviewData {
    asin: string;
    productName: string | null;
    productUrl: string;
    productPrice: string | null;
    productOverallRating: number | null;
    productTotalReviews: number | null;
    reviewId: string;
    reviewUrl: string;
    reviewerName: string | null;
    reviewerProfileUrl: string | null;
    rating: number | null;
    title: string;
    body: string;
    date: string | null;
    dateIso: string | null;
    isVerifiedPurchase: boolean;
    helpfulVotes: number;
    images: string[];
    variant: string | null;
    countryReviewed: string | null;
    marketplace: string;
    scrapedAt: string;
}

const MARKETPLACE_DOMAINS: Record<string, string> = {
    US: 'www.amazon.com',
    UK: 'www.amazon.co.uk',
    DE: 'www.amazon.de',
    FR: 'www.amazon.fr',
    IT: 'www.amazon.it',
    ES: 'www.amazon.es',
    CA: 'www.amazon.ca',
    AU: 'www.amazon.com.au',
    JP: 'www.amazon.co.jp',
    IN: 'www.amazon.in',
    BR: 'www.amazon.com.br',
    MX: 'www.amazon.com.mx',
};

const SORT_PARAMS: Record<string, string> = {
    recent: 'recent',
    helpful: 'helpful',
    top_reviews: '',
};

const RATING_FILTER_PARAMS: Record<string, string> = {
    all: '',
    '5': 'five_star',
    '4': 'four_star',
    '3': 'three_star',
    '2': 'two_star',
    '1': 'one_star',
    positive: 'positive',
    critical: 'critical',
};

function extractAsinFromUrl(url: string): string | null {
    // Match /dp/ASIN, /product/ASIN, /gp/product/ASIN
    const match = url.match(/\/(?:dp|product|gp\/product)\/([A-Z0-9]{10})/i);
    return match ? match[1]!.toUpperCase() : null;
}

function isValidAsin(asin: string): boolean {
    return /^[A-Z0-9]{10}$/i.test(asin);
}

function buildReviewUrl(
    domain: string,
    asin: string,
    pageNumber: number,
    sortBy: string,
    filterRating: string,
    filterVerified: boolean,
    searchKeyword: string,
): string {
    const params = new URLSearchParams();
    params.set('ie', 'UTF8');
    params.set('reviewerType', filterVerified ? 'avp_only_reviews' : 'all_reviews');
    params.set('pageNumber', pageNumber.toString());

    const sortParam = SORT_PARAMS[sortBy] || 'recent';
    if (sortParam) {
        params.set('sortBy', sortParam);
    }

    const ratingParam = RATING_FILTER_PARAMS[filterRating] || '';
    if (ratingParam) {
        params.set('filterByStar', ratingParam);
    }

    if (searchKeyword) {
        params.set('filterByKeyword', searchKeyword);
    }

    return `https://${domain}/product-reviews/${asin}?${params.toString()}`;
}

function parseReviewDate(dateText: string): { date: string | null; dateIso: string | null } {
    // Try patterns like "Reviewed in the United States on January 15, 2026"
    // or "Reviewed in Germany on 15. January 2026"
    const usMatch = dateText.match(/on\s+(\w+\s+\d{1,2},?\s+\d{4})/i);
    if (usMatch) {
        try {
            const parsed = new Date(usMatch[1]!);
            if (!isNaN(parsed.getTime())) {
                const iso = parsed.toISOString().split('T')[0]!;
                return { date: iso, dateIso: parsed.toISOString() };
            }
        } catch { /* fallback below */ }
    }

    // Try ISO-ish format
    const isoMatch = dateText.match(/(\d{4}-\d{2}-\d{2})/);
    if (isoMatch) {
        return { date: isoMatch[1]!, dateIso: `${isoMatch[1]}T00:00:00.000Z` };
    }

    // Try "DD Month YYYY" or "Month DD, YYYY"
    const dateMatch = dateText.match(/(\d{1,2})\.\s*(\w+)\s+(\d{4})/);
    if (dateMatch) {
        try {
            const parsed = new Date(`${dateMatch[2]} ${dateMatch[1]}, ${dateMatch[3]}`);
            if (!isNaN(parsed.getTime())) {
                const iso = parsed.toISOString().split('T')[0]!;
                return { date: iso, dateIso: parsed.toISOString() };
            }
        } catch { /* ignore */ }
    }

    return { date: null, dateIso: null };
}

function parseHelpfulVotes(text: string): number {
    if (!text) return 0;
    // "42 people found this helpful" or "One person found this helpful"
    const match = text.match(/^(\d[\d,]*)\s+people?\s+found/i);
    if (match) return parseInt(match[1]!.replace(/,/g, ''), 10);
    if (/one\s+person/i.test(text)) return 1;
    return 0;
}

function isWithinDateRange(dateStr: string | null, dateFrom: string, dateTo: string): boolean {
    if (!dateStr) return true;
    if (dateFrom && dateStr < dateFrom) return false;
    if (dateTo && dateStr > dateTo) return false;
    return true;
}

function randomDelay(baseMs: number, jitterPercent: number = 30): number {
    const jitter = baseMs * (jitterPercent / 100);
    return baseMs + (Math.random() * 2 - 1) * jitter;
}

await Actor.init();

try {
    const rawInput = (await Actor.getInput<Partial<ActorInput>>()) ?? {};

    const input: ActorInput = {
        asins: rawInput.asins ?? ['B0D5CRCWXC'],
        productUrls: rawInput.productUrls ?? [],
        maxReviews: rawInput.maxReviews ?? 100,
        filterRating: rawInput.filterRating ?? 'all',
        filterVerified: rawInput.filterVerified ?? false,
        sortBy: rawInput.sortBy ?? 'recent',
        dateFrom: rawInput.dateFrom ?? '',
        dateTo: rawInput.dateTo ?? '',
        searchKeyword: rawInput.searchKeyword ?? '',
        includeImages: rawInput.includeImages ?? true,
        includeProductInfo: rawInput.includeProductInfo ?? true,
        marketplace: rawInput.marketplace ?? 'US',
        language: rawInput.language ?? 'auto',
        proxyConfiguration: rawInput.proxyConfiguration ?? { useApifyProxy: true, apifyProxyGroups: ['RESIDENTIAL'] },
    };

    // Validate marketplace
    const domain = MARKETPLACE_DOMAINS[input.marketplace];
    if (!domain) {
        throw new Error(`MARKETPLACE_INVALID: "${input.marketplace}" is not a supported marketplace. Use one of: ${Object.keys(MARKETPLACE_DOMAINS).join(', ')}`);
    }

    // Validate date range
    if (input.dateFrom && input.dateTo && input.dateFrom > input.dateTo) {
        throw new Error('DATE_RANGE_INVALID: dateFrom must be before dateTo.');
    }

    // Extract ASINs from product URLs
    for (const url of input.productUrls) {
        if (!url.match(/amazon\./i)) {
            throw new Error(`URL_INVALID: "${url}" does not match any Amazon domain.`);
        }
        const asin = extractAsinFromUrl(url);
        if (asin) {
            if (!input.asins.includes(asin)) {
                input.asins.push(asin);
            }
        } else {
            log.warning(`Could not extract ASIN from URL: ${url}`);
        }
    }

    // Validate ASINs
    if (input.asins.length === 0) {
        throw new Error('INPUT_INVALID: No ASINs or product URLs provided.');
    }

    if (input.asins.length > 500) {
        throw new Error('INPUT_INVALID: Maximum 500 ASINs allowed.');
    }

    const validAsins: string[] = [];
    for (const asin of input.asins) {
        if (isValidAsin(asin)) {
            validAsins.push(asin.toUpperCase());
        } else {
            log.warning(`ASIN_INVALID: "${asin}" is not a valid ASIN (must be 10 alphanumeric characters). Skipping.`);
        }
    }

    if (validAsins.length === 0) {
        throw new Error('INPUT_INVALID: No valid ASINs found after validation.');
    }

    if (input.searchKeyword && input.searchKeyword.length > 200) {
        input.searchKeyword = input.searchKeyword.substring(0, 200);
        log.warning('Search keyword truncated to 200 characters.');
    }

    log.info('Starting Amazon Reviews Scraper', {
        asins: validAsins.length,
        maxReviews: input.maxReviews,
        filterRating: input.filterRating,
        filterVerified: input.filterVerified,
        sortBy: input.sortBy,
        marketplace: input.marketplace,
    });

    // Set up proxy — residential required for Amazon
    let proxyConfiguration;
    try {
        proxyConfiguration = await Actor.createProxyConfiguration(input.proxyConfiguration);
    } catch (err) {
        log.warning('PROXY_ACCESS_DENIED: Residential proxy required but not available. Upgrade to a paid Apify plan or provide your own residential proxy URL.', { error: String(err) });
        await Actor.exit('Residential proxy required. See logs for details.');
        throw new Error('PROXY_ERROR: Residential proxy required but not available.');
    }

    // Track scraped reviews per ASIN for dedup and limits
    const reviewsByAsin = new Map<string, Set<string>>();
    const productInfoCache = new Map<string, {
        productName: string | null;
        productPrice: string | null;
        productOverallRating: number | null;
        productTotalReviews: number | null;
    }>();

    // Build initial request list — first page for each ASIN
    const initialRequests = validAsins.map(asin => ({
        url: buildReviewUrl(domain, asin, 1, input.sortBy, input.filterRating, input.filterVerified, input.searchKeyword),
        userData: { asin, pageNumber: 1 },
        uniqueKey: `${asin}-page-1`,
    }));

    let totalReviewsScraped = 0;

    const crawler = new PlaywrightCrawler({
        proxyConfiguration,
        maxConcurrency: 2,
        maxRequestRetries: 3,
        requestHandlerTimeoutSecs: 60,
        navigationTimeoutSecs: 30,
        headless: true,
        launchContext: {
            launchOptions: {
                args: ['--no-sandbox', '--disable-setuid-sandbox'],
            },
        },
        preNavigationHooks: [
            async ({ page }) => {
                // Set realistic viewport
                await page.setViewportSize({ width: 1366, height: 768 });
            },
        ],
        async requestHandler({ request, page, response }: PlaywrightCrawlingContext) {
            const asin = request.userData['asin'] as string;
            const pageNumber = request.userData['pageNumber'] as number;
            const statusCode = response?.status() ?? 0;

            if (statusCode === 404) {
                log.warning(`PRODUCT_NOT_FOUND: Product ${asin} not found (404).`);
                return;
            }

            if (statusCode === 503) {
                throw new Error(`RATE_LIMITED: Amazon returned 503 for ${asin}. Retrying.`);
            }

            // Check for CAPTCHA / bot detection
            const pageContent = await page.content();
            if (pageContent.includes('Type the characters you see in this image') ||
                pageContent.includes('Sorry, we just need to make sure you') ||
                pageContent.includes('api-services-support@amazon.com')) {
                throw new Error(`BLOCKED_BY_ANTIBOT: Amazon CAPTCHA detected for ${asin}. Retrying with new session.`);
            }

            // Check for "currently unavailable" product
            if (pageContent.includes('currently unavailable') && pageContent.includes('We don')) {
                log.warning(`PRODUCT_NOT_FOUND: Product ${asin} is currently unavailable.`);
                return;
            }

            log.info(`Processing ${asin} page ${pageNumber}`, { url: request.url });

            // Initialize tracking for this ASIN
            if (!reviewsByAsin.has(asin)) {
                reviewsByAsin.set(asin, new Set());
            }
            const scrapedReviewIds = reviewsByAsin.get(asin)!;

            // Extract product info on first page
            if (pageNumber === 1 && input.includeProductInfo && !productInfoCache.has(asin)) {
                const productInfo = await page.evaluate(() => {
                    const nameEl = document.querySelector('[data-hook="product-link"]') ||
                        document.querySelector('.product-title h1') ||
                        document.querySelector('a[data-hook="product-link"]');
                    const productName = nameEl?.textContent?.trim() || null;

                    const priceEl = document.querySelector('[data-hook="cm-cr-dp-price"]') ||
                        document.querySelector('.product-price');
                    const productPrice = priceEl?.textContent?.trim() || null;

                    // Overall rating
                    const ratingEl = document.querySelector('[data-hook="rating-out-of-text"]') ||
                        document.querySelector('.averageStarRatingNumerical span') ||
                        document.querySelector('[data-hook="average-star-rating"] .a-icon-alt');
                    const ratingText = ratingEl?.textContent?.trim() || '';
                    const ratingMatch = ratingText.match(/([\d.]+)/);
                    const productOverallRating = ratingMatch ? parseFloat(ratingMatch[1]!) : null;

                    // Total review count
                    const totalEl = document.querySelector('[data-hook="total-review-count"]') ||
                        document.querySelector('[data-hook="cr-filter-info-review-rating-count"]');
                    const totalText = totalEl?.textContent?.trim() || '';
                    const totalMatch = totalText.match(/([\d,]+)\s*(total\s+)?rating/i) || totalText.match(/([\d,]+)/);
                    const productTotalReviews = totalMatch ? parseInt(totalMatch[1]!.replace(/,/g, ''), 10) : null;

                    return { productName, productPrice, productOverallRating, productTotalReviews };
                });

                productInfoCache.set(asin, productInfo);
            }

            const cachedProductInfo = productInfoCache.get(asin) ?? {
                productName: null,
                productPrice: null,
                productOverallRating: null,
                productTotalReviews: null,
            };

            // Check if there are no reviews
            const noReviews = await page.evaluate(() => {
                const noReviewsEl = document.querySelector('[data-hook="no-reviews-section"]');
                const bodyText = document.body.textContent || '';
                return !!noReviewsEl || bodyText.includes('There are 0 reviews and 0 ratings');
            });

            if (noReviews) {
                log.info(`NO_REVIEWS: Product ${asin} has no reviews.`);
                return;
            }

            // Extract reviews from the page
            const reviews = await page.evaluate((opts: { includeImages: boolean }) => {
                const reviewElements = document.querySelectorAll('[data-hook="review"]');
                const results: Array<{
                    reviewId: string;
                    reviewerName: string | null;
                    reviewerProfileUrl: string | null;
                    rating: number | null;
                    title: string;
                    body: string;
                    dateText: string;
                    isVerifiedPurchase: boolean;
                    helpfulText: string;
                    images: string[];
                    variant: string | null;
                    countryReviewed: string | null;
                }> = [];

                for (const el of reviewElements) {
                    // Review ID
                    const reviewId = el.getAttribute('id') || '';

                    // Reviewer name
                    const nameEl = el.querySelector('.a-profile-name') ||
                        el.querySelector('[data-hook="review-author"]');
                    const reviewerName = nameEl?.textContent?.trim() || null;

                    // Reviewer profile URL
                    const profileEl = el.querySelector('a.a-profile') as HTMLAnchorElement | null;
                    const reviewerProfileUrl = profileEl?.href || null;

                    // Rating
                    const ratingEl = el.querySelector('[data-hook="review-star-rating"] .a-icon-alt') ||
                        el.querySelector('[data-hook="cmps-review-star-rating"] .a-icon-alt');
                    const ratingText = ratingEl?.textContent?.trim() || '';
                    const ratingMatch = ratingText.match(/([\d.]+)/);
                    const rating = ratingMatch ? parseFloat(ratingMatch[1]!) : null;

                    // Title
                    const titleEl = el.querySelector('[data-hook="review-title"] span:not(.a-icon-alt)') ||
                        el.querySelector('[data-hook="review-title"]');
                    let title = '';
                    if (titleEl) {
                        // Get only the text that's not the star rating alt text
                        const spans = titleEl.querySelectorAll('span');
                        for (const span of spans) {
                            if (!span.classList.contains('a-icon-alt')) {
                                title = span.textContent?.trim() || '';
                                if (title) break;
                            }
                        }
                        if (!title) title = titleEl.textContent?.trim() || '';
                    }

                    // Body
                    const bodyEl = el.querySelector('[data-hook="review-body"] span') ||
                        el.querySelector('[data-hook="review-body"]');
                    const body = bodyEl?.textContent?.trim() || '';

                    // Date and country
                    const dateEl = el.querySelector('[data-hook="review-date"]');
                    const dateText = dateEl?.textContent?.trim() || '';
                    const countryMatch = dateText.match(/Reviewed in (.+?) on/i);
                    const countryReviewed = countryMatch ? countryMatch[1]!.trim() : null;

                    // Verified purchase
                    const verifiedEl = el.querySelector('[data-hook="avp-badge"]') ||
                        el.querySelector('.a-size-mini.a-color-state');
                    const isVerifiedPurchase = !!verifiedEl && /verified/i.test(verifiedEl.textContent || '');

                    // Helpful votes
                    const helpfulEl = el.querySelector('[data-hook="helpful-vote-statement"]') ||
                        el.querySelector('[data-hook="review-voting-widget"] .a-color-tertiary');
                    const helpfulText = helpfulEl?.textContent?.trim() || '';

                    // Images
                    const images: string[] = [];
                    if (opts.includeImages) {
                        const imgEls = el.querySelectorAll('[data-hook="review-image-tile"], .review-image-tile-section img');
                        for (const img of imgEls) {
                            const src = (img as HTMLImageElement).src;
                            if (src) {
                                // Get higher resolution version
                                const hiRes = src.replace(/\._[A-Z]+[0-9_]+_\./, '.');
                                images.push(hiRes);
                            }
                        }
                    }

                    // Variant info
                    const variantEl = el.querySelector('[data-hook="format-strip"]') ||
                        el.querySelector('.review-format-strip');
                    const variant = variantEl?.textContent?.trim() || null;

                    results.push({
                        reviewId,
                        reviewerName,
                        reviewerProfileUrl,
                        rating,
                        title,
                        body,
                        dateText,
                        isVerifiedPurchase,
                        helpfulText,
                        images,
                        variant,
                        countryReviewed,
                    });
                }

                return results;
            }, { includeImages: input.includeImages });

            // Process and push reviews
            const reviewsToProcess: ReviewData[] = [];

            for (const review of reviews) {
                // Deduplicate by reviewId
                if (review.reviewId && scrapedReviewIds.has(review.reviewId)) {
                    continue;
                }

                // Check if we've hit the limit
                if (scrapedReviewIds.size >= input.maxReviews) {
                    break;
                }

                // Parse date
                const { date, dateIso } = parseReviewDate(review.dateText);

                // Apply date range filter
                if (!isWithinDateRange(date, input.dateFrom, input.dateTo)) {
                    continue;
                }

                if (review.reviewId) {
                    scrapedReviewIds.add(review.reviewId);
                }

                const reviewData: ReviewData = {
                    asin,
                    productName: input.includeProductInfo ? cachedProductInfo.productName : null,
                    productUrl: `https://${domain}/dp/${asin}`,
                    productPrice: input.includeProductInfo ? cachedProductInfo.productPrice : null,
                    productOverallRating: input.includeProductInfo ? cachedProductInfo.productOverallRating : null,
                    productTotalReviews: input.includeProductInfo ? cachedProductInfo.productTotalReviews : null,
                    reviewId: review.reviewId,
                    reviewUrl: review.reviewId ? `https://${domain}/gp/customer-reviews/${review.reviewId}` : '',
                    reviewerName: review.reviewerName,
                    reviewerProfileUrl: review.reviewerProfileUrl,
                    rating: review.rating,
                    title: review.title,
                    body: review.body,
                    date,
                    dateIso,
                    isVerifiedPurchase: review.isVerifiedPurchase,
                    helpfulVotes: parseHelpfulVotes(review.helpfulText),
                    images: review.images,
                    variant: review.variant,
                    countryReviewed: review.countryReviewed ? `Reviewed in ${review.countryReviewed}` : null,
                    marketplace: input.marketplace,
                    scrapedAt: new Date().toISOString(),
                };

                reviewsToProcess.push(reviewData);
            }

            if (reviewsToProcess.length > 0) {
                await Actor.pushData(reviewsToProcess);
                totalReviewsScraped += reviewsToProcess.length;

                // PPE charge — one event per review
                try {
                    await Actor.charge({ eventName: 'review-scraped', count: reviewsToProcess.length });
                } catch (err) {
                    log.debug('PPE charge failed (non-fatal)', { error: String(err) });
                }

                log.info(`Scraped ${scrapedReviewIds.size} reviews for ${asin} (page ${pageNumber}, ${reviewsToProcess.length} new)`);
            } else {
                log.info(`No new reviews found on page ${pageNumber} for ${asin}`);
            }

            // Check if we need more pages
            if (scrapedReviewIds.size < input.maxReviews) {
                // Check for next page
                const hasNextPage = await page.evaluate(() => {
                    const nextBtn = document.querySelector('[data-hook="pagination-bar"] .a-last:not(.a-disabled) a') ||
                        document.querySelector('li.a-last:not(.a-disabled) a');
                    return !!nextBtn;
                });

                if (hasNextPage && reviews.length > 0) {
                    const nextPage = pageNumber + 1;
                    // Amazon caps at ~50 pages (500 reviews)
                    if (nextPage <= 50) {
                        const nextUrl = buildReviewUrl(
                            domain, asin, nextPage,
                            input.sortBy, input.filterRating, input.filterVerified, input.searchKeyword,
                        );

                        await crawler.addRequests([{
                            url: nextUrl,
                            userData: { asin, pageNumber: nextPage },
                            uniqueKey: `${asin}-page-${nextPage}`,
                        }]);

                        // Delay between pages to avoid detection
                        const delay = randomDelay(4000);
                        await new Promise(resolve => setTimeout(resolve, delay));
                    } else {
                        log.info(`Reached Amazon's pagination limit for ${asin} (~500 reviews visible).`);
                    }
                }
            }

            // Delay between requests for anti-bot
            const delay = randomDelay(3000);
            await new Promise(resolve => setTimeout(resolve, delay));
        },
        async failedRequestHandler({ request }) {
            const asin = request.userData['asin'] as string;
            log.warning(`Failed to scrape reviews after retries`, { asin, url: request.url });
        },
    });

    await crawler.run(initialRequests);

    log.info(`Amazon Reviews Scraper complete. Total reviews scraped: ${totalReviewsScraped}`);

} catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('INPUT_INVALID') || message.startsWith('URL_INVALID') ||
        message.startsWith('MARKETPLACE_INVALID') || message.startsWith('DATE_RANGE_INVALID')) {
        log.error(message);
        await Actor.exit(message);
    } else {
        log.error(`Actor failed: ${message}`);
        throw err;
    }
} finally {
    await Actor.exit();
}
