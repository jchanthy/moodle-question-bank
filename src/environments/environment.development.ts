// Local development environment (used automatically by `ng serve` / `npm start`)
// Points to Local Supabase running in Docker — NEVER touches live production data.
// Run `npm run db:start` and `npm run db:status` to verify local URL & key.
export const environment = {
  production: false,
  supabaseUrl: 'http://127.0.0.1:55321',
  supabaseKey: 'sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH',
  features: {
    testPool: false, // Test pool / pre-test rooms retired in favor of Moodle quizzes
  },
};
