CREATE TYPE "order_status" AS ENUM('draft', 'open', 'in_progress', 'completed', 'cancelled');--> statement-breakpoint
CREATE TYPE "order_type" AS ENUM('dine_in', 'takeaway', 'delivery');--> statement-breakpoint
CREATE TYPE "order_line_item_status" AS ENUM('placed', 'fired', 'voided', 'comped');--> statement-breakpoint
CREATE TYPE "check_status" AS ENUM('open', 'paid', 'voided');--> statement-breakpoint
CREATE TYPE "order_discount_type" AS ENUM('percent', 'amount');--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"order_number" integer NOT NULL,
	"type" "order_type" NOT NULL,
	"status" "order_status" DEFAULT 'draft'::"order_status" NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"table_id" uuid,
	"customer_name" varchar(100),
	"customer_phone" varchar(30),
	"public_token" uuid,
	"server_user_id" text,
	"notes" text,
	"subtotal" integer DEFAULT 0 NOT NULL,
	"tax_total" integer DEFAULT 0 NOT NULL,
	"discount_total" integer DEFAULT 0 NOT NULL,
	"service_total" integer DEFAULT 0 NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "orders_workspace_id_order_number_unique" UNIQUE("workspace_id","order_number")
);
--> statement-breakpoint
CREATE TABLE "order_line_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"order_id" uuid NOT NULL,
	"menu_item_id" uuid NOT NULL,
	"item_name" varchar(100) NOT NULL,
	"variant_name" varchar(100),
	"unit_price" integer NOT NULL,
	"tax_rate" integer NOT NULL,
	"quantity" integer NOT NULL,
	"status" "order_line_item_status" DEFAULT 'placed'::"order_line_item_status" NOT NULL,
	"course_id" uuid,
	"seat_number" integer,
	"note" text,
	"voided_reason" varchar(255),
	"comped_reason" varchar(255),
	"voided_by_user_id" text,
	"comped_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_line_item_modifiers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"line_item_id" uuid NOT NULL,
	"modifier_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"price_delta" integer NOT NULL,
	CONSTRAINT "order_line_item_modifiers_line_modifier_unique" UNIQUE("line_item_id","modifier_id")
);
--> statement-breakpoint
CREATE TABLE "courses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"order_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"position" integer NOT NULL,
	"fired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "courses_order_id_position_unique" UNIQUE("order_id","position")
);
--> statement-breakpoint
CREATE TABLE "checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"order_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"status" "check_status" DEFAULT 'open'::"check_status" NOT NULL,
	"subtotal" integer DEFAULT 0 NOT NULL,
	"tax_total" integer DEFAULT 0 NOT NULL,
	"discount_total" integer DEFAULT 0 NOT NULL,
	"service_total" integer DEFAULT 0 NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checks_order_id_name_unique" UNIQUE("order_id","name")
);
--> statement-breakpoint
CREATE TABLE "check_line_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"check_id" uuid NOT NULL,
	"line_item_id" uuid NOT NULL CONSTRAINT "check_line_items_line_item_unique" UNIQUE,
	"added_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_discounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"order_id" uuid,
	"check_id" uuid,
	"type" "order_discount_type" NOT NULL,
	"value" integer NOT NULL,
	"reason" varchar(255) NOT NULL,
	"approved_by_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_discounts_one_scope" CHECK (("order_id" is not null and "check_id" is null) or ("order_id" is null and "check_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"key" varchar(255) NOT NULL,
	"request_hash" varchar(64) NOT NULL,
	"response_status" integer,
	"response_body" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_workspace_id_key_unique" UNIQUE("workspace_id","key")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "orders_public_token_unique" ON "orders" ("public_token") WHERE "public_token" is not null;--> statement-breakpoint
CREATE INDEX "orders_workspace_id_status_idx" ON "orders" ("workspace_id","status");--> statement-breakpoint
CREATE INDEX "orders_workspace_id_table_id_idx" ON "orders" ("workspace_id","table_id");--> statement-breakpoint
CREATE INDEX "order_line_items_order_id_status_idx" ON "order_line_items" ("order_id","status");--> statement-breakpoint
CREATE INDEX "order_line_items_course_id_idx" ON "order_line_items" ("course_id");--> statement-breakpoint
CREATE INDEX "courses_order_id_idx" ON "courses" ("order_id");--> statement-breakpoint
CREATE INDEX "checks_order_id_idx" ON "checks" ("order_id");--> statement-breakpoint
CREATE INDEX "check_line_items_check_id_idx" ON "check_line_items" ("check_id");--> statement-breakpoint
CREATE INDEX "order_discounts_order_id_idx" ON "order_discounts" ("order_id");--> statement-breakpoint
CREATE INDEX "order_discounts_check_id_idx" ON "order_discounts" ("check_id");--> statement-breakpoint
CREATE INDEX "idempotency_keys_workspace_id_created_at_idx" ON "idempotency_keys" ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_table_id_tables_id_fkey" FOREIGN KEY ("table_id") REFERENCES "tables"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_server_user_id_user_id_fkey" FOREIGN KEY ("server_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "order_line_items" ADD CONSTRAINT "order_line_items_order_id_orders_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "order_line_items" ADD CONSTRAINT "order_line_items_menu_item_id_menu_items_id_fkey" FOREIGN KEY ("menu_item_id") REFERENCES "menu_items"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "order_line_items" ADD CONSTRAINT "order_line_items_course_id_courses_id_fkey" FOREIGN KEY ("course_id") REFERENCES "courses"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "order_line_items" ADD CONSTRAINT "order_line_items_voided_by_user_id_user_id_fkey" FOREIGN KEY ("voided_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "order_line_items" ADD CONSTRAINT "order_line_items_comped_by_user_id_user_id_fkey" FOREIGN KEY ("comped_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "order_line_item_modifiers" ADD CONSTRAINT "order_line_item_modifiers_line_item_id_order_line_items_id_fkey" FOREIGN KEY ("line_item_id") REFERENCES "order_line_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "order_line_item_modifiers" ADD CONSTRAINT "order_line_item_modifiers_modifier_id_modifiers_id_fkey" FOREIGN KEY ("modifier_id") REFERENCES "modifiers"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "courses" ADD CONSTRAINT "courses_order_id_orders_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "checks" ADD CONSTRAINT "checks_order_id_orders_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "check_line_items" ADD CONSTRAINT "check_line_items_check_id_checks_id_fkey" FOREIGN KEY ("check_id") REFERENCES "checks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "check_line_items" ADD CONSTRAINT "check_line_items_line_item_id_order_line_items_id_fkey" FOREIGN KEY ("line_item_id") REFERENCES "order_line_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "order_discounts" ADD CONSTRAINT "order_discounts_order_id_orders_id_fkey" FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "order_discounts" ADD CONSTRAINT "order_discounts_check_id_checks_id_fkey" FOREIGN KEY ("check_id") REFERENCES "checks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "order_discounts" ADD CONSTRAINT "order_discounts_approved_by_user_id_user_id_fkey" FOREIGN KEY ("approved_by_user_id") REFERENCES "user"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;