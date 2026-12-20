-- Costs per km of the ACI tables, loaded by the administrator once a year (scripts/aci.ts):
-- for each model the wear (tyres, maintenance, depreciation, without fuel) and the total cost
-- per km (the usual mileage allowance). The owners search their model in the latest year and
-- the app proposes the values for their history (vehicle_rates): nothing is applied by itself.
CREATE TABLE aci_costs (
	id serial PRIMARY KEY,
	year integer NOT NULL CHECK (year BETWEEN 2000 AND 2100),
	make text NOT NULL,
	model text NOT NULL,
	fuel_type text CHECK (fuel_type IN ('petrol', 'diesel', 'lpg', 'electric', 'hybrid')),
	wear double precision CHECK (wear >= 0 AND wear <= 10),
	cost double precision CHECK (cost >= 0 AND cost <= 10),
	CHECK (wear IS NOT NULL OR cost IS NOT NULL)
);
CREATE INDEX aci_costs_year ON aci_costs (year);
