CREATE TYPE "ingredient_base_unit" AS ENUM('gram', 'ml', 'each');--> statement-breakpoint
CREATE TYPE "stock_movement_source_type" AS ENUM('purchase_order', 'stock_count', 'order');--> statement-breakpoint
CREATE TYPE "stock_movement_type" AS ENUM('receipt', 'depletion', 'waste', 'count_adjustment', 'manual_adjustment');--> statement-breakpoint
CREATE TYPE "purchase_order_status" AS ENUM('draft', 'sent', 'received', 'closed', 'cancelled');--> statement-breakpoint
CREATE TYPE "stock_count_status" AS ENUM('open', 'completed');--> statement-breakpoint
CREATE TABLE "suppliers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"email" varchar(255),
	"phone" varchar(50),
	"notes" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "suppliers_workspace_id_name_unique" UNIQUE("workspace_id","name")
);
--> statement-breakpoint
CREATE TABLE "ingredients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"base_unit" "ingredient_base_unit" NOT NULL,
	"cost_per_base_unit" integer DEFAULT 0 NOT NULL,
	"supplier_id" uuid,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ingredients_workspace_id_name_unique" UNIQUE("workspace_id","name")
);
--> statement-breakpoint
CREATE TABLE "unit_conversions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"from_unit" varchar(50) NOT NULL,
	"to_unit" varchar(50) NOT NULL,
	"factor" numeric(18,8) DEFAULT '1' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "unit_conversions_workspace_from_to_unique" UNIQUE("workspace_id","from_unit","to_unit")
);
--> statement-breakpoint
CREATE TABLE "stock_movements" (
	"seq" bigserial PRIMARY KEY,
	"workspace_id" uuid NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"type" "stock_movement_type" NOT NULL,
	"quantity" numeric(14,4) NOT NULL,
	"unit" varchar(50) NOT NULL,
	"unit_cost" integer,
	"source_type" "stock_movement_source_type",
	"source_id" uuid,
	"actor_user_id" text,
	"reason" varchar(255),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "purchase_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"status" "purchase_order_status" DEFAULT 'draft'::"purchase_order_status" NOT NULL,
	"expected_at" timestamp with time zone,
	"received_at" timestamp with time zone,
	"reference" varchar(100),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "purchase_order_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"purchase_order_id" uuid NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"quantity" numeric(14,4) NOT NULL,
	"unit" varchar(50) NOT NULL,
	"unit_cost" integer NOT NULL,
	"received_quantity" numeric(14,4) DEFAULT '0' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "purchase_order_lines_order_ingredient_unique" UNIQUE("purchase_order_id","ingredient_id")
);
--> statement-breakpoint
CREATE TABLE "recipes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"menu_item_id" uuid NOT NULL,
	"variant_id" uuid,
	"version" integer NOT NULL,
	"yield_qty" numeric(14,4) NOT NULL,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "recipe_ingredients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"recipe_id" uuid NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"quantity" numeric(14,4) NOT NULL,
	"unit" varchar(50) NOT NULL,
	"waste_percent" integer DEFAULT 0 NOT NULL,
	"cost_per_base_unit" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recipe_ingredients_recipe_ingredient_unique" UNIQUE("recipe_id","ingredient_id")
);
--> statement-breakpoint
CREATE TABLE "modifier_ingredient_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"modifier_id" uuid NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"quantity" numeric(14,4) NOT NULL,
	"unit" varchar(50) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "modifier_ingredient_links_modifier_ingredient_unique" UNIQUE("modifier_id","ingredient_id")
);
--> statement-breakpoint
CREATE TABLE "stock_counts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"status" "stock_count_status" DEFAULT 'open'::"stock_count_status" NOT NULL,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stock_count_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"stock_count_id" uuid NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"counted_quantity" numeric(14,4) NOT NULL,
	"unit" varchar(50) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stock_count_lines_count_ingredient_unique" UNIQUE("stock_count_id","ingredient_id")
);
--> statement-breakpoint
CREATE TABLE "par_levels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"workspace_id" uuid NOT NULL,
	"ingredient_id" uuid NOT NULL,
	"par_quantity" numeric(14,4) NOT NULL,
	"reorder_threshold" numeric(14,4) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "par_levels_workspace_ingredient_unique" UNIQUE("workspace_id","ingredient_id")
);
--> statement-breakpoint
CREATE INDEX "stock_movements_workspace_ingredient_seq_idx" ON "stock_movements" ("workspace_id","ingredient_id","seq");--> statement-breakpoint
CREATE INDEX "stock_movements_workspace_created_at_idx" ON "stock_movements" ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "purchase_orders_workspace_created_at_idx" ON "purchase_orders" ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "recipes_item_version_unique" ON "recipes" ("menu_item_id","version") WHERE "variant_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "recipes_item_variant_version_unique" ON "recipes" ("menu_item_id","variant_id","version") WHERE "variant_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "recipes_item_current_unique" ON "recipes" ("menu_item_id") WHERE "is_current" = true and "variant_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "recipes_item_variant_current_unique" ON "recipes" ("menu_item_id","variant_id") WHERE "is_current" = true and "variant_id" is not null;--> statement-breakpoint
CREATE INDEX "recipes_menu_item_idx" ON "recipes" ("menu_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_counts_workspace_open_unique" ON "stock_counts" ("workspace_id") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "stock_counts_workspace_created_at_idx" ON "stock_counts" ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "suppliers" ADD CONSTRAINT "suppliers_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ingredients" ADD CONSTRAINT "ingredients_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ingredients" ADD CONSTRAINT "ingredients_supplier_id_suppliers_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "unit_conversions" ADD CONSTRAINT "unit_conversions_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_ingredient_id_ingredients_id_fkey" FOREIGN KEY ("ingredient_id") REFERENCES "ingredients"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_actor_user_id_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_supplier_id_suppliers_id_fkey" FOREIGN KEY ("supplier_id") REFERENCES "suppliers"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_purchase_order_id_purchase_orders_id_fkey" FOREIGN KEY ("purchase_order_id") REFERENCES "purchase_orders"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_ingredient_id_ingredients_id_fkey" FOREIGN KEY ("ingredient_id") REFERENCES "ingredients"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "recipes" ADD CONSTRAINT "recipes_menu_item_id_menu_items_id_fkey" FOREIGN KEY ("menu_item_id") REFERENCES "menu_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "recipes" ADD CONSTRAINT "recipes_variant_id_item_variants_id_fkey" FOREIGN KEY ("variant_id") REFERENCES "item_variants"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "recipe_ingredients" ADD CONSTRAINT "recipe_ingredients_recipe_id_recipes_id_fkey" FOREIGN KEY ("recipe_id") REFERENCES "recipes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "recipe_ingredients" ADD CONSTRAINT "recipe_ingredients_ingredient_id_ingredients_id_fkey" FOREIGN KEY ("ingredient_id") REFERENCES "ingredients"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "modifier_ingredient_links" ADD CONSTRAINT "modifier_ingredient_links_modifier_id_modifiers_id_fkey" FOREIGN KEY ("modifier_id") REFERENCES "modifiers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "modifier_ingredient_links" ADD CONSTRAINT "modifier_ingredient_links_ingredient_id_ingredients_id_fkey" FOREIGN KEY ("ingredient_id") REFERENCES "ingredients"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "stock_count_lines" ADD CONSTRAINT "stock_count_lines_stock_count_id_stock_counts_id_fkey" FOREIGN KEY ("stock_count_id") REFERENCES "stock_counts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "stock_count_lines" ADD CONSTRAINT "stock_count_lines_ingredient_id_ingredients_id_fkey" FOREIGN KEY ("ingredient_id") REFERENCES "ingredients"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "par_levels" ADD CONSTRAINT "par_levels_workspace_id_workspaces_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "par_levels" ADD CONSTRAINT "par_levels_ingredient_id_ingredients_id_fkey" FOREIGN KEY ("ingredient_id") REFERENCES "ingredients"("id") ON DELETE CASCADE;