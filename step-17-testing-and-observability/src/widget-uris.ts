// The ui:// addresses of the widgets, in a file of their own so tool code
// (and the Node.js tests that import it) doesn't pull in the built HTML.
export const WIDGET = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  // Step 14: progress of a report task, then the finished report.
  taskStatus: "ui://stockroom/task-status.html",
} as const;
