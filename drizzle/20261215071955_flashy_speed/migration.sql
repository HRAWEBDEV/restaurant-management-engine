CREATE TYPE "kitchen_ticket_state" AS ENUM('queued', 'preparing', 'ready', 'served', 'recalled');--> statement-breakpoint
CREATE TYPE "kitchen_ticket_item_state" AS ENUM('queued', 'preparing', 'ready', 'voided');--> statement-breakpoint
CREATE TABLE "kitchen_tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"course_id" uuid,
	"table_id" uuid,
	"station_id" uuid,
	"state" "kitchen_ticket_state" DEFAULT 'queued'::"kitchen_ticket_state" NOT NULL,
	"source_event_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kitchen_tickets_workspace_source_event_station_unique" UNIQUE("workspace_id","source_event_id","station_id")
);
--> statement-breakpoint
CREATE TABLE "kitchen_ticket_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ticket_id" uuid NOT NULL,
	"line_item_id" uuid NOT NULL CONSTRAINT "kitchen_ticket_items_line_item_unique" UNIQUE,
	"station_id" uuid,
	"state" "kitchen_ticket_item_state" DEFAULT 'queued'::"kitchen_ticket_item_state" NOT NULL,
	"started_at" timestamp with time zone,
	"bumped_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ticket_item_transitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"ticket_item_id" uuid NOT NULL,
	"from_state" "kitchen_ticket_item_state",
	"to_state" "kitchen_ticket_item_state" NOT NULL,
	"reason" text,
	"actor_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "kitchen_tickets_workspace_state_created_at_idx" ON "kitchen_tickets" ("workspace_id","state","created_at");--> statement-breakpoint
CREATE INDEX "kitchen_tickets_workspace_order_id_idx" ON "kitchen_tickets" ("workspace_id","order_id");--> statement-breakpoint
CREATE INDEX "kitchen_ticket_items_ticket_id_state_idx" ON "kitchen_ticket_items" ("ticket_id","state");--> statement-breakpoint
CREATE INDEX "ticket_item_transitions_item_id_created_at_idx" ON "ticket_item_transitions" ("ticket_item_id","created_at");--> statement-breakpoint
ALTER TABLE "kitchen_tickets" ADD CONSTRAINT "kitchen_tickets_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "kitchen_tickets" ADD CONSTRAINT "kitchen_tickets_order_id_orders_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "kitchen_tickets" ADD CONSTRAINT "kitchen_tickets_course_id_courses_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "kitchen_tickets" ADD CONSTRAINT "kitchen_tickets_table_id_tables_id_fkey" FOREIGN KEY ("table_id") REFERENCES "tables"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "kitchen_tickets" ADD CONSTRAINT "kitchen_tickets_station_id_kitchen_stations_id_fkey" FOREIGN KEY ("station_id") REFERENCES "kitchen_stations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "kitchen_ticket_items" ADD CONSTRAINT "kitchen_ticket_items_ticket_id_kitchen_tickets_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "kitchen_tickets"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "kitchen_ticket_items" ADD CONSTRAINT "kitchen_ticket_items_line_item_id_order_line_items_id_fkey" FOREIGN KEY ("line_item_id") REFERENCES "order_line_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "kitchen_ticket_items" ADD CONSTRAINT "kitchen_ticket_items_station_id_kitchen_stations_id_fkey" FOREIGN KEY ("station_id") REFERENCES "kitchen_stations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "ticket_item_transitions" ADD CONSTRAINT "ticket_item_transitions_VKOMNts80int_fkey" FOREIGN KEY ("ticket_item_id") REFERENCES "kitchen_ticket_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ticket_item_transitions" ADD CONSTRAINT "ticket_item_transitions_actor_user_id_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "user"("id") ON DELETE SET NULL;