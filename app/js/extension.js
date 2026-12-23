(function () {
    "use strict";

    const CONFIG = {
        // Line item custom field that holds the ORIGINAL rate (information + base for the calculation).
        RATE_FIELD: "cf_rate",

        // Any line item custom field whose API name starts with one of these
        // prefixes is treated as a percentage discount.
        FIELD_PREFIXES: ["cf_additional_discount", "cf_disc_"],

        // "sequential": each discount applies to the already-reduced price.
        // "combined":   discounts are added together and applied once.
        MODE: "sequential",

        // Optional: map dropdown labels to percentages when the label has no number.
        // Example: { "Seller": 5, "Distributor": 3 }
        LABEL_PERCENT_MAP: {},

        DECIMAL_PLACES: 2,
        DEBOUNCE_MS: 300
    };

    let processing = false;
    let timer = null;

    // Remembers which item each line had, to notice when the item is changed.
    const lastItemId = new Map();

    function round(value) {
        return Number(Number(value).toFixed(CONFIG.DECIMAL_PLACES));
    }

    function getCustomField(item, apiName) {
        const fields = item.item_custom_fields || [];

        return fields.find(function (f) {
            return f.api_name === apiName;
        });
    }

    function isDiscountField(apiName) {
        return CONFIG.FIELD_PREFIXES.some(function (prefix) {
            return String(apiName || "").indexOf(prefix) === 0;
        });
    }

    // Returns a percentage, 0 for an empty value, or NaN if unreadable.
    function parsePercent(raw) {
        if (raw === null || raw === undefined || raw === "") {
            return 0;
        }

        const text = String(raw).trim();

        if (Object.prototype.hasOwnProperty.call(CONFIG.LABEL_PERCENT_MAP, text)) {
            return Number(CONFIG.LABEL_PERCENT_MAP[text]);
        }

        const direct = Number(text);
        if (Number.isFinite(direct)) {
            return direct;
        }

        // Dropdown text such as "Seller 5%": take the first number found.
        const match = text.match(/\d+(\.\d+)?/);
        return match ? Number(match[0]) : NaN;
    }

    function getDiscounts(item) {
        const fields = item.item_custom_fields || [];
        const discounts = [];

        fields.forEach(function (f) {
            if (!isDiscountField(f.api_name)) return;

            discounts.push({
                field: f.api_name,
                percent: parsePercent(f.value)
            });
        });

        return discounts;
    }

    // Multiplier for the additional discounts, or null if invalid.
    function getNetFactor(discounts) {
        for (let i = 0; i < discounts.length; i++) {
            const p = discounts[i].percent;
            if (!Number.isFinite(p) || p < 0 || p > 100) {
                console.warn("Invalid discount, line skipped:", discounts[i]);
                return null;
            }
        }

        if (CONFIG.MODE === "combined") {
            const total = discounts.reduce(function (sum, d) {
                return sum + d.percent;
            }, 0);

            if (total > 100) {
                console.warn("Combined discount exceeds 100%, line skipped:", total);
                return null;
            }

            return 1 - total / 100;
        }

        return discounts.reduce(function (factor, d) {
            return factor * (1 - d.percent / 100);
        }, 1);
    }

    // Copy of the line's custom fields with cf_rate set to the given value.
    // The whole list is sent so other custom fields (the discounts) are not cleared.
    function withOriginalRate(item, value) {
        const fields = (item.item_custom_fields || [])
            .filter(function (f) {
                return f.api_name !== CONFIG.RATE_FIELD;
            })
            .map(function (f) {
                return { api_name: f.api_name, value: f.value };
            });

        fields.push({ api_name: CONFIG.RATE_FIELD, value: String(value) });

        return fields;
    }

    async function calculateDiscount() {

        if (processing) return;

        processing = true;

        try {
            const response = await ZFAPPS.get("invoice");
            const invoice = response.invoice || response;
            const items = invoice.line_items || [];
            const seenKeys = new Set();

            for (let i = 0; i < items.length; i++) {

                const item = items[i];
                const key = item.line_item_id || ("row_" + i);
                seenKeys.add(key);

                const quantity = Number(item.quantity || 1);
                const currentRate = Number(item.rate || 0);

                if (
                    !Number.isFinite(quantity) ||
                    quantity <= 0 ||
                    !Number.isFinite(currentRate)
                ) {
                    continue;
                }

                const discounts = getDiscounts(item);
                const factor = getNetFactor(discounts);

                if (factor === null) {
                    continue;
                }

                // Did the user pick a different item on this line?
                const itemChanged =
                    lastItemId.has(key) &&
                    lastItemId.get(key) !== item.item_id;

                lastItemId.set(key, item.item_id);

                // Original rate = cf_rate. If it is empty (or the item changed),
                // the current Rate is the original rate and gets copied into cf_rate.
                const rateField = getCustomField(item, CONFIG.RATE_FIELD);
                const storedRate = rateField ? Number(rateField.value) : NaN;
                const hasStoredRate =
                    rateField &&
                    rateField.value !== null &&
                    rateField.value !== undefined &&
                    rateField.value !== "" &&
                    Number.isFinite(storedRate);

                const needsFill = itemChanged || !hasStoredRate;
                const originalRate = needsFill ? currentRate : storedRate;

                const newRate = round(originalRate * factor);

                // Nothing to do: cf_rate is filled and Rate is already correct.
                // (This also prevents change-event loops.)
                if (!needsFill && round(currentRate) === newRate) {
                    continue;
                }

                console.log("Updating invoice line:", {
                    line: i + 1,
                    mode: CONFIG.MODE,
                    originalRate: originalRate,
                    discounts: discounts,
                    newRate: newRate,
                    lineAmountBeforeNativeDiscount: round(newRate * quantity)
                });

                const payload = { rate: String(newRate) };

                if (needsFill) {
                    payload.item_custom_fields = withOriginalRate(item, originalRate);
                }

                await ZFAPPS.set(
                    "invoice.line_items[" + i + "]",
                    payload
                );
            }

            // Forget lines that were removed.
            Array.from(lastItemId.keys()).forEach(function (key) {
                if (!seenKeys.has(key)) {
                    lastItemId.delete(key);
                }
            });

        } catch (error) {
            console.error(
                "Discount calculation error:",
                error
            );
        } finally {
            processing = false;
        }
    }

    function scheduleCalculation() {
        clearTimeout(timer);

        timer = setTimeout(function () {
            calculateDiscount();
        }, CONFIG.DEBOUNCE_MS);
    }

    window.onload = function () {

        ZFAPPS.extension.init()
            .then(function (App) {

                console.log(
                    "Invoice Background Discount Calculator Initialized"
                );

                App.instance.on(
                    "ON_INVOICE_CHANGE",
                    function () {
                        scheduleCalculation();
                    }
                );

            })
            .catch(function (error) {
                console.error(
                    "Widget initialization failed:",
                    error
                );
            });
    };

})();