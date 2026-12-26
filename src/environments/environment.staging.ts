// Staging environment (used by `ng build --configuration staging` / `npm run build:staging`)
// Currently points to the linked hosted Supabase project (xtcvzevqbfvczhuwdisz).
// If you create a dedicated Staging Supabase project later, replace the URL and publishable key below.
export const environment = {
  production: false,
  staging: true,
  supabaseUrl: 'https://xtcvzevqbfvczhuwdisz.supabase.co',
  supabaseKey: 'sb_publishable_YIVmJ8WTTcxE4BA_20kzlQ_EWRUou4O',
  features: {
    testPool: false, // Test pool / pre-test rooms retired in favor of Moodle quizzes
  },
};
