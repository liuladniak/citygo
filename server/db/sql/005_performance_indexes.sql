-- Indexes for the queries the API runs most (lists, stats, joins by booking or tour).
-- Apply by hand in the Supabase SQL editor. Safe to run twice.

CREATE INDEX IF NOT EXISTS bookings_tour_date_idx ON bookings (tour_date);
CREATE INDEX IF NOT EXISTS bookings_status_tour_date_idx ON bookings (status, tour_date);
CREATE INDEX IF NOT EXISTS bookings_created_at_idx ON bookings (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS bookings_tour_id_idx ON bookings (tour_id);
CREATE INDEX IF NOT EXISTS bookings_time_slot_id_idx ON bookings (time_slot_id);
CREATE INDEX IF NOT EXISTS booking_payments_booking_status_idx ON booking_payments (booking_id, status);
CREATE INDEX IF NOT EXISTS booking_payments_notes_idx ON booking_payments (notes);
CREATE INDEX IF NOT EXISTS booking_assignments_booking_status_idx ON booking_assignments (booking_id, status);
CREATE INDEX IF NOT EXISTS booking_assignments_guide_id_idx ON booking_assignments (guide_id);
CREATE INDEX IF NOT EXISTS booking_guest_names_booking_id_idx ON booking_guest_names (booking_id);
CREATE INDEX IF NOT EXISTS booking_activity_log_booking_id_idx ON booking_activity_log (booking_id);
CREATE INDEX IF NOT EXISTS images_tour_id_idx ON images (tour_id);
CREATE INDEX IF NOT EXISTS highlights_tour_id_idx ON highlights (tour_id);
CREATE INDEX IF NOT EXISTS tour_time_slots_tour_id_idx ON tour_time_slots (tour_id);
CREATE INDEX IF NOT EXISTS tour_unavailable_dates_tour_date_idx ON tour_unavailable_dates (tour_id, unavailable_date);
CREATE INDEX IF NOT EXISTS tour_recurring_unavailabilities_tour_id_idx ON tour_recurring_unavailabilities (tour_id);
CREATE INDEX IF NOT EXISTS tour_itinerary_coordinates_tour_id_idx ON tour_itinerary_coordinates (tour_id);
CREATE INDEX IF NOT EXISTS tour_activity_log_tour_id_idx ON tour_activity_log (tour_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks (status);
CREATE INDEX IF NOT EXISTS tasks_assigned_to_idx ON tasks (assigned_to);
CREATE INDEX IF NOT EXISTS task_comments_task_id_idx ON task_comments (task_id);
