import { definePlugin } from "@outer/authoring/plugin"
import { Provider } from "@outer/authoring/runtime"

export const modelPrices = Provider.make({
  id: "model-prices",
  displayName: "Model prices",
  description: "List prices for model calls, from models.dev.",
  enabledByDefault: true,
  spaceImport: false,
  capabilities: [
    {
      type: "price_table",
      tableId: "models-dev",
      displayName: "models.dev list prices",
      path: "assets/prices.json",
    },
  ],
})

export default definePlugin({
  id: "model-prices",
  name: "Model prices",
  description:
    "List prices for every model provider models.dev lists, used to cost each model call.",
  tags: ["models", "pricing"],
  image: "./assets/icon.svg",
  enabledByDefault: true,
  providers: [modelPrices],
})
