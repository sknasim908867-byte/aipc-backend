const mongoose = require('mongoose');
const dotenv = require('dotenv');

dotenv.config({ path: './.env' });

const DB = process.env.DATABASE || process.env.MONGO_URI;

mongoose.connect(DB).then(() => {
    console.log('🔥 Database Connected!');
    deleteAllUsers();
}).catch(err => {
    console.log('❌ DB Connection Error:', err);
});

const deleteAllUsers = async () => {
    try {
        const UserCollection = mongoose.connection.db.collection('users');

        // ১. বর্তমানে কতজন ইউজার আছে চেক করা
        const count = await UserCollection.countDocuments();
        console.log(`📊 Found ${count} users in database.`);

        if (count > 0) {
            // ২. সব ইউজার ডিলিট করা
            await UserCollection.deleteMany({});
            console.log(`✅ Successfully deleted all ${count} users!`);
        } else {
            console.log('ℹ️ No users found to delete.');
        }

        // ৩. ইনডেক্স ক্লিন করা (সেফটির জন্য)
        try {
            await UserCollection.dropIndex("userId_1");
            console.log('🔄 Index cleaned up.');
        } catch (e) {
            // ইনডেক্স না থাকলে সমস্যা নেই
        }

    } catch (error) {
        console.log('❌ Error:', error.message);
    }
    process.exit();
};
