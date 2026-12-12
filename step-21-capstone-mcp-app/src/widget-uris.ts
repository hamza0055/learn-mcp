// The ui:// addresses of the widgets, in a file of their own so tool code
// (and the Node.js tests that import it) doesn't pull in the built HTML.
export const WIDGET = {
  // list_stock: the stock table (search, filter, low-stock highlight).
  stockTable: "ui://stockroom-inventory/stock-table.html",
  // open_reorder_form: suggested reorders by supplier, editable, one click to create.
  reorderForm: "ui://stockroom-inventory/reorder-form.html",
  // create_purchase_order / get_purchase_order / approve / receive: one order as a card.
  poCard: "ui://stockroom-inventory/po-card.html",
  // show_inventory_dashboard: KPI cards, in/out chart, urgent items, latest orders.
  dashboard: "ui://stockroom-inventory/dashboard.html",
} as const;
