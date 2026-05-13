const mongoose = require('mongoose');
const dotenv = require('dotenv');

dotenv.config({ path: './.env' });

const DB = process.env.DATABASE || process.env.MONGO_URI;

mongoose.connect(DB).then(() => {
    console.log('🔥 Database Connected!');
    fixUsers();
}).catch(err => {
    console.log('❌ DB Connection Error:', err);
});

const fixUsers = async () => {
    try {
        const User = mongoose.connection.db.collection('users');
        
        // ১. যাদের userId নাল (null) তাদের ডিলিট করা
        const result = await User.deleteMany({ userId: null });
        console.log(`✅ Deleted ${result.deletedCount} bad users (userId: null).`);

        // ২. সেফটির জন্য ইনডেক্স রিসেট করা
        try {
            await User.dropIndex("userId_1");
            console.log('🔄 Old index dropped for safety.');
        } catch (e) {
            console.log('ℹ️ Index is already clean.');
        }

    } catch (error) {
        console.log('❌ Error:', error.message);
    }
    process.exit();
};
