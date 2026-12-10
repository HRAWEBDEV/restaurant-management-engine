CREATE TABLE "item_variants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"menu_item_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"price_delta" integer NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "item_variants_menu_item_id_name_unique" UNIQUE("menu_item_id","name")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "item_variants_item_default_unique" ON "item_variants" ("menu_item_id") WHERE "is_default" = true;--> statement-breakpoint
ALTER TABLE "item_variants" ADD CONSTRAINT "item_variants_menu_item_id_menu_items_id_fkey" FOREIGN KEY ("menu_item_id") REFERENCES "menu_items"("id") ON DELETE CASCADE;