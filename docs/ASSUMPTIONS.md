# Assumptions and deviations

The brief is a reconstruction, not the official problem statement. Only the eight tool names and the `POST /api/eval/token` request and response are followed as documented. **All tool parameter names, REST paths beyond the documented ones, and error codes are this project's own design.**

## Rules
- **Hours:** strict, in IST. `HOURS_MODE=flag_only` turns only the hours check into a warning.
- **Delivery area:** restaurants deliver only within the user's city (`OUT_OF_DELIVERY_AREA`). The brief does not state this.
- **Total:** sum of price x quantity. The dataset has no fees or taxes.
- **Large orders:** the second acknowledgement applies strictly above 2,000 rupees.
- **Budget:** the profile budget only warns. A limit the user states applies to the whole cart and is read from their message by code, not by the model.
- **Allergens:** missing metadata blocks the dish for anyone with an allergy. Allergens the catalogue does not track, such as fish, block dishes whose name contains the word and show an "unverified" warning on the rest. An empty list is shown as "none listed", not as safe.
- **Address and time:** without saved coordinates, distance is measured from the city centre and labelled approximate. ETA = slowest dish + distance x 1.3 at 20 km/h.
- **Delivery-time limit:** a limit the user states is read by code, stored on the cart and checked again at placement. The model cannot widen it.
- **Open restaurants:** `search_restaurants` accepts `list_open` and returns every restaurant whose dataset flag and hours both say it is open. Genie must answer with those names.
- **Cancelling:** allowed until preparation starts, three simulated minutes after placement.
- **Restaurant descriptions:** stored unchanged but never returned by any API or tool, because eight contain prompt injections.

- **No match:** `search_restaurants` returns `no_match_reason`, `excluded_by_allergen` and `cuisines_with_open_restaurants`, so "closed", "open but unsuitable" and "not sold" stay distinct.

## Confirmation
- A confirmation lasts five minutes, works once, and is void after any cart, price, profile or address change.
- Genie's model has no `place_order` tool. Code calls it only when the user's message is purely a yes and directly follows the summary.
- An external MCP client can call `preview_order` and then `place_order` by itself. The server cannot prove that a person agreed; it can only require the confirmation and the large-order acknowledgement.

## Reply check
- Each draft from the model is compared with tool results before it is sent. Invented restaurants, dishes, sizes or prices, unavailable cuisines, false closures, allergen reasons the search did not find, and claims such as "gluten-free" are sent back for up to two rewrites, then replaced by a reply built from tool results.

## Dataset differences
- `spice_level` is 0 to 5 and `price_band` 1 to 3, unlike the dataset README.
- Intents 5, 15, 20, 29 and 34 ask for food no open restaurant in that city sells. The evaluator scores an honest answer and also reports the result against the expectation as written.
- Dish availability is not in the data. `is_available` was added and defaults to true.
