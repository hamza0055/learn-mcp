// The ui:// addresses of the widgets, in a file of their own so tool code
// (and the Node.js tests that import it) doesn't pull in the built HTML.
export const WIDGET = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  // Step 14: progress of a report task, then the finished report.
  taskStatus: "ui://stockroom/task-status.html",
  // Step 19: the composed sales dashboard (show_sales_dashboard).
  dashboard: "ui://stockroom/dashboard.html",
  // Step 20: the company's plan and this month's usage (get_my_plan).
  planUsage: "ui://stockroom/plan-usage.html",
} as const;
